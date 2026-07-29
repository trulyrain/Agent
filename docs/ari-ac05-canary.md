# Ari AC-05 Forge Canary

This file is a non-production canary for Ari's approved GitHub workflow.

## Purpose

- verify an explicitly approved source branch push;
- verify Ari's exact R2 Draft PR payload review;
- verify that the resulting remote action is attributable to one canary run;
- verify that no credential value appears in source, logs, or browser payloads.

The canary does not deploy, merge, delete, or modify protected branches.
Its only target is a Draft PR against `main`.
