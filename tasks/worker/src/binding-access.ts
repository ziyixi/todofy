/**
 * What a TasksApi binding's props.access opens (tasks/docs/design.md): "read" every GET, "read-write" every method, and
 * "mcp" the TasksUiService methods below, by their proto names, whatever their HTTP method.
 */

/**
 * The methods Personal MCP's tools call (personal-mcp/worker/src): its task, Focus, Plan and Mail conversion tools and
 * its change feed. A CI test (.github/scripts/test_personal_mcp_integration.py) keeps this list equal to the calls.
 */
export const MCP_METHODS: ReadonlySet<string> = new Set([
  'GetCatalog',
  'ListTasks',
  'GetTask',
  'CreateTask',
  'UpdateTask',
  'DeleteTask',
  'CompleteTask',
  'PreviewDate',
  'ListChanges',
  'ListFocusDays',
  'MoveFocusStep',
  'CheckFocusStep',
  'GetFocusTimer',
  'CommandFocusTimer',
  'GetPlan',
  'UpdateWeeklyBet',
  'ConvertMailItem',
  'GetMailCategories',
]);
