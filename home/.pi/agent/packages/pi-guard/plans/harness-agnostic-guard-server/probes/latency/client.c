/* Native hook-shim stand-in (Rust proxy): read stdin payload, connect to the
 * daemon socket, send one JSON line, read one line, print it, exit. Any error
 * prints a deny and exits 0 (fail closed). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
static void deny(void){ puts("{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"guard unavailable\"}}"); exit(0); }
int main(int argc,char**argv){
  static char in[1<<16]; size_t n=fread(in,1,sizeof in-2,stdin); in[n++]='\n';
  int s=socket(AF_UNIX,SOCK_STREAM,0); if(s<0)deny();
  struct sockaddr_un a={0}; a.sun_family=AF_UNIX; strncpy(a.sun_path,argv[1],sizeof a.sun_path-1);
  if(connect(s,(void*)&a,sizeof a))deny();
  if(write(s,in,n)!=(ssize_t)n)deny();
  static char out[1<<16]; size_t m=0; ssize_t r;
  while((r=read(s,out+m,sizeof out-m))>0){ m+=r; if(memchr(out,'\n',m))break; }
  if(m==0)deny(); fwrite(out,1,m,stdout); return 0; }
