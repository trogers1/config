import fs from "node:fs";
import net from "node:net";

/**
 * Leave a real Unix socket, with nothing listening on it, in the place of
 * `filePath`. It is bound beside the path and moved over it, so closing the
 * server does not remove it.
 */
export async function plantSocket({
  filePath,
}: {
  readonly filePath: string;
}): Promise<void> {
  const boundPath = `${filePath}.s`;
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(boundPath, resolve);
  });
  fs.renameSync(boundPath, filePath);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}
