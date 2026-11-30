/* bench N cmd args...: spawn cmd N times with a fixed PreToolUse payload on
 * stdin, wait for exit, record wall time per call, print percentiles in ms. */
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
extern char **environ;
static int cmp(const void*a,const void*b){double x=*(double*)a,y=*(double*)b;return x<y?-1:x>y;}
int main(int argc,char**argv){
  int n=atoi(argv[1]); double*t=malloc(n*sizeof*t);
  const char*p="{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"true\"},\"session_id\":\"s\",\"cwd\":\"/tmp\"}";
  for(int i=0;i<n;i++){
    int in[2],out[2]; pipe(in); pipe(out);
    posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa,in[0],0); posix_spawn_file_actions_adddup2(&fa,out[1],1);
    posix_spawn_file_actions_addclose(&fa,in[1]); posix_spawn_file_actions_addclose(&fa,out[0]);
    struct timespec a,b; clock_gettime(CLOCK_MONOTONIC,&a);
    pid_t pid; if(posix_spawn(&pid,argv[2],&fa,NULL,argv+2,environ)){perror("spawn");return 1;}
    close(in[0]); close(out[1]); write(in[1],p,strlen(p)); close(in[1]);
    char buf[4096]; while(read(out[0],buf,sizeof buf)>0) {} close(out[0]);
    int st; waitpid(pid,&st,0); clock_gettime(CLOCK_MONOTONIC,&b);
    t[i]=(b.tv_sec-a.tv_sec)*1e3+(b.tv_nsec-a.tv_nsec)/1e6; posix_spawn_file_actions_destroy(&fa);
  }
  qsort(t,n,sizeof*t,cmp);
  printf("n=%d p50=%.2fms p95=%.2fms p99=%.2fms max=%.2fms\n",n,t[n/2],t[n*95/100],t[n*99/100],t[n-1]);
}
