/** Native PowerShell AST facts. Raw source is diagnostic text, never expansion authority. */
/** UTF-16 offsets of the element in the parsed source. */
interface PowerShellExtent { start?: number; end?: number }
export type PowerShellValueArgument =
  | ({ kind: "literal"; text: string; value: string } & PowerShellExtent)
  | ({ kind: "dynamic"; text: string; scriptBlock?: true; /** An array literal's constant string values, each a path operand of its own. */ elements?: string[];
    /** The array also holds a non-constant element. */ partial?: true } & PowerShellExtent);
export type PowerShellArgument = PowerShellValueArgument
  | ({ kind: "parameter"; text: string; name: string; argument?: PowerShellValueArgument } & PowerShellExtent);
export interface PowerShellAstSummary {
  errors: string[];
  /** `piped`: an earlier pipeline element feeds the command its input. */
  commands: Array<{ name: string | null; text: string; arguments: PowerShellArgument[]; piped?: true }>;
  redirections: PowerShellArgument[];
  unsupported: string[];
  /** Member invocations: the statically resolved type of a static call, and a constant member name. */
  members?: Array<{ type: string | null; member: string | null }>;
  /** The parser itself could not run; `errors` holds why. */
  parserFailed?: true;
}

export function normalizePowerShellAstSummary(raw: unknown): PowerShellAstSummary {
  const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid PowerShell AST record");
    return value as Record<string, unknown>;
  };
  const strings = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error("Invalid PowerShell AST string collection");
    return value as string[];
  };
  const extent = (item: Record<string, unknown>): PowerShellExtent => {
    if (item.start == null && item.end == null) return {};
    const { start, end } = item;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (start as number) < 0 || (end as number) < (start as number)) {
      throw new Error("Invalid PowerShell AST extent");
    }
    return { start: start as number, end: end as number };
  };
  const valueArgument = (value: unknown): PowerShellValueArgument => {
    const item = record(value);
    if (typeof item.text !== "string") throw new Error("Invalid PowerShell AST argument source");
    if (item.kind === "literal" && typeof item.value === "string") return { kind: "literal", text: item.text, value: item.value, ...extent(item) };
    if (item.kind === "dynamic" && (item.scriptBlock == null || item.scriptBlock === true)) {
      return { kind: "dynamic", text: item.text, ...(item.scriptBlock === true ? { scriptBlock: true as const } : {}),
        ...(item.elements == null ? {} : { elements: strings(item.elements) }), ...(item.partial === true ? { partial: true as const } : {}), ...extent(item) };
    }
    throw new Error("Invalid PowerShell AST value argument");
  };
  const argument = (value: unknown): PowerShellArgument => {
    const item = record(value);
    if (item.kind === "parameter" && typeof item.name === "string" && typeof item.text === "string") return {
      kind: "parameter", text: item.text, name: item.name,
      ...(item.argument == null ? {} : { argument: valueArgument(item.argument) }), ...extent(item),
    };
    return valueArgument(value);
  };
  const input = record(raw);
  if (!Array.isArray(input.commands) || !Array.isArray(input.redirections)) throw new Error("Missing PowerShell AST collections");
  const optionalString = (value: unknown): string | null => {
    if (value !== null && typeof value !== "string") throw new Error("Invalid PowerShell AST member");
    return value;
  };
  if (!Array.isArray(input.members)) throw new Error("Missing PowerShell AST collections");
  return {
    errors: strings(input.errors), unsupported: strings(input.unsupported),
    members: input.members.map((value) => {
      const item = record(value);
      return { type: optionalString(item.type), member: optionalString(item.member) };
    }),
    redirections: input.redirections.map(argument),
    commands: input.commands.map((value) => {
      const item = record(value);
      if ((item.name !== null && typeof item.name !== "string") || typeof item.text !== "string" || !Array.isArray(item.arguments)
        || (item.piped != null && typeof item.piped !== "boolean")) throw new Error("Invalid PowerShell AST command");
      return { name: item.name, text: item.text, arguments: item.arguments.map(argument), ...(item.piped === true ? { piped: true as const } : {}) };
    }),
  };
}

function powerShellAstParser(source: string): string {
  return `
$ErrorActionPreference = 'Stop'
$cmd = ${source}
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($cmd, [ref]$tokens, [ref]$errors)
function Describe-Argument($node) {
  if ($node -is [System.Management.Automation.Language.CommandParameterAst]) {
    $value = $null
    if ($null -ne $node.Argument) { $value = Describe-Argument $node.Argument }
    return [ordered]@{ kind = 'parameter'; text = $node.Extent.Text; name = $node.ParameterName; argument = $value; start = $node.Extent.StartOffset; end = $node.Extent.EndOffset }
  }
  if ($node -is [System.Management.Automation.Language.StringConstantExpressionAst] -or
      ($node -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $node.NestedExpressions.Count -eq 0) -or
      $node -is [System.Management.Automation.Language.ConstantExpressionAst]) {
    return [ordered]@{ kind = 'literal'; text = $node.Extent.Text; value = [string]$node.Value; start = $node.Extent.StartOffset; end = $node.Extent.EndOffset }
  }
  if ($node -is [System.Management.Automation.Language.VariableExpressionAst] -and
      $node.VariablePath.UserPath -in @('true', 'false')) {
    return [ordered]@{ kind = 'literal'; text = $node.Extent.Text; value = $node.VariablePath.UserPath; start = $node.Extent.StartOffset; end = $node.Extent.EndOffset }
  }
  $described = [ordered]@{ kind = 'dynamic'; text = $node.Extent.Text; start = $node.Extent.StartOffset; end = $node.Extent.EndOffset }
  if ($node -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { $described.scriptBlock = $true }
  if ($node -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    $constants = @($node.Elements | Where-Object { $_ -is [System.Management.Automation.Language.StringConstantExpressionAst] })
    $described.elements = @($constants | ForEach-Object { [string]$_.Value })
    if ($constants.Count -ne $node.Elements.Count) { $described.partial = $true }
  }
  return $described
}
$commands = @(
  $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object {
      [ordered]@{
        name = $_.GetCommandName()
        text = $_.Extent.Text
        piped = $_.Parent -is [System.Management.Automation.Language.PipelineAst] -and $_.Parent.PipelineElements.IndexOf($_) -gt 0
        arguments = @($_.CommandElements | ForEach-Object { Describe-Argument $_ })
      }
    }
)
$redirections = @(
  $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FileRedirectionAst] }, $true) |
    ForEach-Object { Describe-Argument $_.Location }
)
$pureTypes = @(
  'System.SByte', 'System.Byte', 'System.Int16', 'System.UInt16', 'System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64',
  'System.Single', 'System.Double', 'System.Decimal', 'System.Numerics.BigInteger', 'System.String', 'System.Boolean', 'System.Char',
  'System.DateTime', 'System.TimeSpan', 'System.Guid', 'System.Version', 'System.Text.RegularExpressions.Regex', 'System.Array',
  'System.Object', 'System.Collections.Hashtable', 'System.Collections.Specialized.OrderedDictionary',
  'System.Management.Automation.PSObject', 'System.Management.Automation.PSCustomObject', 'System.Void'
)
function Test-PureType($typeName) {
  if ($typeName.FullName -eq 'ordered') { return $true }
  $resolved = $typeName.GetReflectionType()
  while ($null -ne $resolved -and $resolved.IsArray) { $resolved = $resolved.GetElementType() }
  $null -ne $resolved -and $pureTypes -contains $resolved.FullName
}
function Test-ImpureConversion($node) {
  if ($node -is [System.Management.Automation.Language.TypeConstraintAst]) { return -not (Test-PureType $node.TypeName) }
  if ($node -isnot [System.Management.Automation.Language.BinaryExpressionAst] -or $node.Operator -notin @('As', 'Is', 'IsNot')) { return $false }
  $constant = $node.Right -is [System.Management.Automation.Language.TypeExpressionAst]
  # -is and -isnot only test a constant, resolved type; -as converts, so its type must be a value type.
  if ($node.Operator -ne 'As') { return -not $constant -or $null -eq $node.Right.TypeName.GetReflectionType() }
  -not $constant -or -not (Test-PureType $node.Right.TypeName)
}
# Variables that change how later commands bind or run; a string naming one reaches it through the variable cmdlets or drive.
$bindingVariables = '(?i)psdefaultparametervalues|psmoduleautoloadingpreference|executioncontext|psemailserver'
function Test-BindingVariable($node) {
  ($node -is [System.Management.Automation.Language.VariableExpressionAst] -and $node.VariablePath.UserPath -match $bindingVariables) -or
  ($node -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $node.Value -match $bindingVariables)
}
# A drive- or provider-qualified variable ($C:x, $alias:x, $function:x, braced or not) reads or writes through that provider.
# Scope modifiers are not drive-qualified, so only env stays ordinary here and any other drive or new provider refuses.
# workflow: parses as a drive outside a workflow, and a drive of that name can be mapped.
$ordinaryVariableQualifiers = @('env', 'variable', 'global', 'local', 'script', 'private', 'using')
# A script that maps or removes a drive anywhere can point env: at a filesystem, so there every drive-qualified variable refuses.
$driveMutations = @('new-psdrive', 'remove-psdrive', 'ndr', 'rdr', 'mount')
$mutatesDrive = $null -ne $ast.Find({ param($node)
  $node -is [System.Management.Automation.Language.CommandAst] -and $null -ne $node.GetCommandName() -and
    $node.GetCommandName().Substring($node.GetCommandName().LastIndexOf('\\') + 1) -in $driveMutations
}, $true)
function Test-ProviderVariable($node) {
  $node -is [System.Management.Automation.Language.VariableExpressionAst] -and $node.VariablePath.IsDriveQualified -and
    ($mutatesDrive -or $node.VariablePath.DriveName -notin $ordinaryVariableQualifiers)
}
function Test-MemberTarget($node) {
  $null -ne $node -and $node.Find({ param($inner) $inner -is [System.Management.Automation.Language.MemberExpressionAst] }, $true)
}
$unsupported = @(
  $ast.FindAll({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -or
    $node -is [System.Management.Automation.Language.UsingStatementAst] -or
    $node -is [System.Management.Automation.Language.TypeDefinitionAst] -or
    (Test-ImpureConversion $node) -or
    (Test-BindingVariable $node) -or
    (Test-ProviderVariable $node) -or
    ($node -is [System.Management.Automation.Language.AssignmentStatementAst] -and (Test-MemberTarget $node.Left)) -or
    ($node -is [System.Management.Automation.Language.UnaryExpressionAst] -and
      $node.TokenKind -in @('PlusPlus', 'MinusMinus', 'PostfixPlusPlus', 'PostfixMinusMinus') -and (Test-MemberTarget $node.Child))
  }, $true) | ForEach-Object { if (Test-ProviderVariable $_) { 'ProviderVariable' } else { $_.GetType().Name } }
)
$members = @(
  $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true) |
    ForEach-Object {
      $type = $null
      if ($_.Static -and $_.Expression -is [System.Management.Automation.Language.TypeExpressionAst]) {
        $resolved = $_.Expression.TypeName.GetReflectionType()
        if ($null -ne $resolved) { $type = $resolved.FullName }
      }
      $member = $null
      if ($_.Member -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $member = $_.Member.Value }
      [ordered]@{ type = $type; member = $member }
    }
)
[ordered]@{
  errors = @($errors | ForEach-Object { $_.Message })
  commands = $commands
  redirections = $redirections
  unsupported = $unsupported
  members = $members
} | ConvertTo-Json -Depth 16 -Compress
`;
}

// Reads stdin as UTF-8 regardless of the console code page, keeping a leading byte-order mark as command text.
export const POWER_SHELL_AST_PARSER = powerShellAstParser("[System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false).ReadToEnd()");

// Only AST input is embedded; decoding never executes the supplied source.
export function powerShellAstParserFor(command: string): string {
  const input = Buffer.from(command, "utf8").toString("base64");
  return powerShellAstParser(`[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${input}'))`);
}
