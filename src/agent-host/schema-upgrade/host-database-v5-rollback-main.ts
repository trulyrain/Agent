import { runHostDatabaseV5RollbackCli } from "./host-database-v5-upgrade-cli";

void runHostDatabaseV5RollbackCli(process.argv.slice(2), {
  environment: process.env,
}).then((result) => {
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
}).catch(() => {
  process.stdout.write(
    '{"code":"rollback_failed","ok":false,"schemaVersion":1}\n',
  );
  process.exitCode = 3;
});
