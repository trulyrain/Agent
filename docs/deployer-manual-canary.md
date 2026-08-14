# Deployment Readiness Canary Manual

## Scope

This canary proposes only the deployment-readiness documentation and rollback-plan metadata. It does not execute tests, health checks, deployment, rollback, remote calls, credential changes, or Trusted Health Runner R2.

## Host-owned materialization boundary

The Coding Agent proposes exact file content in a read-only runtime. The Host is responsible for validating the proposed bytes, materializing exactly the approved files in the managed Git worktree, creating a clean local commit, and capturing artifact and worktree receipt evidence.

No assertion of materialization, commit creation, artifact capture, service health, or command success is made by this document.

## Review boundary

Deployment Readiness review must use only the trusted server snapshot and the dependency receipt fields `worktreeResult` and `worktreeEvidence`. Review must not write files, materialize content, create commits, execute tests or health checks, or perform deployment activity.

## Pre-deploy health boundary

Actual pre-deploy health remains a separate Review-stage action requiring exact user approval for Trusted Health Runner R2. This canary neither creates `ops/pre-deploy-health.json` nor records a health result.

## Prohibited actions

External push, PR/MR creation, deployment, merge, deletion, credential changes, remote calls, and Trusted Health Runner R2 execution are outside this canary.
