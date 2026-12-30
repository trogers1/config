import packageJson from "../package.json";

/**
 * The version the daemon reports in its welcome: the package's own version,
 * read from `package.json`, so it cannot drift from it. The handshake test
 * expects the welcome to carry `package.json`'s version.
 */
export const daemonVersion = packageJson.version;
