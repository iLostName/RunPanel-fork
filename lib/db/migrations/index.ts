import type { Migration, MigrationProvider } from "kysely/migration";
import * as initial from "./001-initial";
import * as buildLogToFile from "./002-build-log-to-file";
import * as sessionsAndLimits from "./003-sessions-and-limits";
import * as standaloneServices from "./004-standalone-services";
import * as backupsAndAutostart from "./005-backups-and-autostart";
import * as historyIndexes from "./006-history-indexes";
import * as serviceLink from "./007-service-link";
import * as accessRules from "./008-access-rules";
import * as webhookHookId from "./009-webhook-hook-id";
import * as deployPolling from "./010-deploy-polling";
import * as pinnedCommit from "./011-pinned-commit";
import * as serviceDataPath from "./012-service-data-path";
import * as serviceMounts from "./013-service-mounts";
import * as projectMountApply from "./014-project-mount-apply";
import * as projectRepoPath from "./015-project-repo-path";
import * as oneTimeCommands from "./016-one-time-commands";
import * as deploymentContract from "./017-deployment-contract";
import * as dropContainerId from "./018-drop-container-id";
import * as folders from "./019-folders";
import * as scheduledRestart from "./020-scheduled-restart";
import * as projectBackupSettings from "./021-project-backup-settings";
import * as serviceDisplayName from "./022-service-display-name";
import * as usersAndPermissions from "./023-users-and-permissions";
import * as cluster from "./024-cluster";
import * as domains from "./025-domains";
import * as domainCloudflare from "./026-domain-cloudflare";
import * as oneTimeHistoryIndex from "./027-one-time-history-index";
import * as clusterLastSeen from "./028-cluster-last-seen";
import * as sourceUrlCredentials from "./029-source-url-credentials";
import * as hostPassword from "./030-host-password";
import * as apiTokens from "./031-api-tokens";
import * as notifications from "./032-notifications";
import * as metricSamples from "./033-metric-samples";
import * as uptime from "./034-uptime";
import * as twoFactor from "./035-two-factor";
import * as backupVerifications from "./036-backup-verifications";
import * as hostRedirect from "./037-host-redirect";
import * as panelHost from "./040-panel-host";
import * as projectTasks from "./041-project-tasks";
import * as backupEncryption from "./044-backup-encryption";
import * as backupCopies from "./045-backup-copies";
import * as pushDevices from "./049-push-devices";
import * as githubLogin from "./050-github-login";
import * as livePort from "./052-live-port";
import * as sharedVariables from "./051-shared-variables";
import * as environments from "./053-environments";
import * as previews from "./054-previews";
import * as maintenance from "./055-maintenance";
import * as githubAccounts from "./056-github-accounts";
import * as projectNotes from "./057-project-notes";
import * as traffic from "./058-traffic";
import * as sleep from "./059-sleep";
import * as badges from "./060-badges";
import * as notifyActions from "./061-notify-actions";
import * as heartbeats from "./062-heartbeats";
import * as weeklySummary from "./063-weekly-summary";
import * as security from "./064-security";
import * as appErrors from "./065-app-errors";
import * as ciGate from "./066-ci-gate";
import * as envCheck from "./068-env-check";
import * as deployNotes from "./069-deploy-notes";
import * as envHistory from "./070-env-history";
import * as trash from "./072-trash";
import * as dataCopy from "./073-data-copy";
import * as projectMoves from "./074-project-moves";

/**
 * Migrations are registered statically rather than read from disk with
 * `FileMigrationProvider`: Next bundles this code, so the on-disk layout at
 * runtime is not the source layout and a directory scan would find nothing.
 *
 * Keys are ordered lexicographically by Kysely — keep the numeric prefix.
 */
export const migrations: Record<string, Migration> = {
  "001-initial": initial,
  "002-build-log-to-file": buildLogToFile,
  "003-sessions-and-limits": sessionsAndLimits,
  "004-standalone-services": standaloneServices,
  "005-backups-and-autostart": backupsAndAutostart,
  "006-history-indexes": historyIndexes,
  "007-service-link": serviceLink,
  "008-access-rules": accessRules,
  "009-webhook-hook-id": webhookHookId,
  "010-deploy-polling": deployPolling,
  "011-pinned-commit": pinnedCommit,
  "012-service-data-path": serviceDataPath,
  "013-service-mounts": serviceMounts,
  "014-project-mount-apply": projectMountApply,
  "015-project-repo-path": projectRepoPath,
  "016-one-time-commands": oneTimeCommands,
  "017-deployment-contract": deploymentContract,
  "018-drop-container-id": dropContainerId,
  "019-folders": folders,
  "020-scheduled-restart": scheduledRestart,
  "021-project-backup-settings": projectBackupSettings,
  "022-service-display-name": serviceDisplayName,
  "023-users-and-permissions": usersAndPermissions,
  "024-cluster": cluster,
  "025-domains": domains,
  "026-domain-cloudflare": domainCloudflare,
  "027-one-time-history-index": oneTimeHistoryIndex,
  "028-cluster-last-seen": clusterLastSeen,
  "029-source-url-credentials": sourceUrlCredentials,
  "030-host-password": hostPassword,
  "031-api-tokens": apiTokens,
  "032-notifications": notifications,
  "033-metric-samples": metricSamples,
  "034-uptime": uptime,
  "035-two-factor": twoFactor,
  "036-backup-verifications": backupVerifications,
  "037-host-redirect": hostRedirect,
  "040-panel-host": panelHost,
  "041-project-tasks": projectTasks,
  "044-backup-encryption": backupEncryption,
  "045-backup-copies": backupCopies,
  "049-push-devices": pushDevices,
  "050-github-login": githubLogin,
  "052-live-port": livePort,
  "051-shared-variables": sharedVariables,
  "053-environments": environments,
  "054-previews": previews,
  "055-maintenance": maintenance,
  "056-github-accounts": githubAccounts,
  "057-project-notes": projectNotes,
  "058-traffic": traffic,
  "059-sleep": sleep,
  "060-badges": badges,
  "061-notify-actions": notifyActions,
  "062-heartbeats": heartbeats,
  "063-weekly-summary": weeklySummary,
  "064-security": security,
  "065-app-errors": appErrors,
  "066-ci-gate": ciGate,
  "068-env-check": envCheck,
  "069-deploy-notes": deployNotes,
  "070-env-history": envHistory,
  "072-trash": trash,
  "073-data-copy": dataCopy,
  "074-project-moves": projectMoves,
};

export class StaticMigrationProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return migrations;
  }
}
