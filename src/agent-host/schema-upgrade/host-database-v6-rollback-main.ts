import { runHostDatabaseV6RollbackCli } from "./host-database-v6-upgrade-cli";

void runHostDatabaseV6RollbackCli(process.argv.slice(2), {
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
