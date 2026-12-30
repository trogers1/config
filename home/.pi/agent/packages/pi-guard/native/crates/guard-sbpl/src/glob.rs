//! sandbox-runtime's `globToRegex`, reproduced step for step: the same
//! sequence of global replacements, so any pattern (including unusual ones)
//! compiles to the identical regular expression.

pub(crate) fn glob_to_regex(glob: &str) -> String {
    let mut escaped = String::with_capacity(glob.len() * 2);
    for character in glob.chars() {
        // `.replace(/[.^$+{}()|\\]/g, '\\$&')`
        if matches!(
            character,
            '.' | '^' | '$' | '+' | '{' | '}' | '(' | ')' | '|' | '\\'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    let escaped = escape_unclosed_bracket(&escaped);
    let converted = escaped
        .replace("**/", "__GLOBSTAR_SLASH__")
        .replace("**", "__GLOBSTAR__")
        .replace('*', "[^/]*")
        .replace('?', "[^/]")
        .replace("__GLOBSTAR_SLASH__", "(.*/)?")
        .replace("__GLOBSTAR__", ".*");
    format!("^{converted}$")
}

/// `.replace(/\[([^\]]*?)$/g, '\\[$1')`: the leftmost `[` with no `]` after it
/// gets a backslash. The match runs to the end of the string, so at most one
/// bracket changes.
fn escape_unclosed_bracket(text: &str) -> String {
    let unclosed = text
        .match_indices('[')
        .map(|(index, _)| index)
        .find(|&index| !text[index + 1..].contains(']'));
    match unclosed {
        Some(index) => format!("{}\\{}", &text[..index], &text[index..]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::glob_to_regex;

    #[test]
    fn converts_globstars_stars_and_questions() {
        assert_eq!(glob_to_regex("/a/**/.env*"), "^/a/(.*/)?\\.env[^/]*$");
        assert_eq!(glob_to_regex("/a/**"), "^/a/.*$");
        assert_eq!(glob_to_regex("/a/?.txt"), "^/a/[^/]\\.txt$");
    }

    #[test]
    fn escapes_only_the_leftmost_unclosed_bracket() {
        assert_eq!(glob_to_regex("/a[b[c"), "^/a\\[b[c$");
        assert_eq!(glob_to_regex("/a[b]c[d"), "^/a[b]c\\[d$");
        assert_eq!(glob_to_regex("/a[bc]"), "^/a[bc]$");
    }
}
