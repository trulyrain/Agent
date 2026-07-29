import { runHostDatabaseV9RollbackCli } from "./host-database-v9-upgrade-cli";

void runHostDatabaseV9RollbackCli(process.argv.slice(2), process.env)
  .then((result) => {
    process.stdout.write(result.stdout);
    process.exitCode = result.exitCode;
  })
  .catch(() => {
    process.stdout.write(
      '{"code":"rollback_failed","ok":false,"schemaVersion":1}\n',
    );
    process.exitCode = 3;
  });
