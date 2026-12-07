// Grant only aggregate tables. These tables contain no SQL text or row values.
export const statementTable = 'performance_schema.events_statements_summary_by_user_by_event_name';
export const transactionTable = 'performance_schema.events_transactions_summary_by_user_by_event_name';
export const connectionTable = 'performance_schema.users';

export const counterTables = [statementTable, transactionTable, connectionTable];
