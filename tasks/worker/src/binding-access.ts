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
  'GetFocusTimer',
  'GetPlan',
  'UpdateWeeklyBet',
  'ConvertMailItem',
  'GetMailCategories',
]);

/**
 * The methods the owner's assistant and the phone's widget may call as declared tools (assistant/tools.toml), which the
 * AssistantApi entrypoint admits and no other. The same CI test keeps it equal to the table.
 */
export const ASSISTANT_METHODS: ReadonlySet<string> = new Set(['CheckFocusStep', 'CommandFocusTimer']);
