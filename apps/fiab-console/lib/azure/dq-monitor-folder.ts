/** The Databricks folder for the dashboard of a table's monitor: each table has its own. */
export const monitorFolder = (fullName: string): string => `/Shared/loom-monitoring/${fullName.trim().toLowerCase()}`;
