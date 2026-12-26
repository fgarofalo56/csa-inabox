/** The Databricks schema a dbt or SQLMesh item builds into when its target names none. */
export const itemSchema = (itemId: string): string => `loom_${itemId.replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 12)}`;
