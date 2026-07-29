import { runHostDatabaseV7UpgradeCli } from "./host-database-v7-upgrade-cli";

void runHostDatabaseV7UpgradeCli(process.argv.slice(2), {
  environment: process.env,
})
  .then((result) => {
    process.stdout.write(result.stdout);
    process.exitCode = result.exitCode;
  })
  .catch(() => {
    process.stdout.write(
      '{"code":"upgrade_failed","ok":false,"schemaVersion":1}\n',
    );
    process.exitCode = 3;
  });
