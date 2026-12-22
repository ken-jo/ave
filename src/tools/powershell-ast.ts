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
  /** `piped`: an earlier pipeline element feeds the command its input; `pipedVariable`: the pipeline starts with an expression
   * that reads a variable or a subexpression. */
  commands: Array<{ name: string | null; text: string; arguments: PowerShellArgument[]; piped?: true; pipedVariable?: true }>;
  redirections: PowerShellArgument[];
  unsupported: string[];
  /** Member invocations: the statically resolved type of a static call, and a constant member name. */
  members?: Array<{ type: string | null; member: string | null }>;
  /** Unconditional leading literal assignments, followed only by standalone unadorned commands. */
  literalAssignments?: Array<{ start: number; end: number; name: string; value: string }>;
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
  if (input.literalAssignments != null && !Array.isArray(input.literalAssignments)) throw new Error("Invalid PowerShell assignment list");
  const literalAssignments = input.literalAssignments?.map((value) => {
    const item = record(value);
    const { start, end } = extent(item);
    if (start === undefined || end === undefined || end <= start ||
        typeof item.name !== "string" || !/^[a-zA-Z_]\w*$/u.test(item.name) || typeof item.value !== "string") {
      throw new Error("Invalid PowerShell literal assignment");
    }
    return { start, end, name: item.name, value: item.value };
  });
  return {
    errors: strings(input.errors), unsupported: strings(input.unsupported),
    ...(literalAssignments?.length ? { literalAssignments } : {}),
    members: input.members.map((value) => {
      const item = record(value);
      return { type: optionalString(item.type), member: optionalString(item.member) };
    }),
    redirections: input.redirections.map(argument),
    commands: input.commands.map((value) => {
      const item = record(value);
      if ((item.name !== null && typeof item.name !== "string") || typeof item.text !== "string" || !Array.isArray(item.arguments)
        || (item.piped != null && typeof item.piped !== "boolean") || (item.pipedVariable != null && typeof item.pipedVariable !== "boolean")) {
        throw new Error("Invalid PowerShell AST command");
      }
      return { name: item.name, text: item.text, arguments: item.arguments.map(argument), ...(item.piped === true ? { piped: true as const } : {}),
        ...(item.piped === true && item.pipedVariable === true ? { pipedVariable: true as const } : {}) };
    }),
  };
}

// Comment lines and indentation are dropped: the contained parse carries the script on its command line.
function powerShellAstParser(source: string): string {
  return `
$initialVariables = @(Get-Variable -Scope Global | ForEach-Object Name)
$ErrorActionPreference = 'Stop'
$cmd = ${source}
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($cmd, [ref]$tokens, [ref]$errors)
function Describe-Argument($n) {
  if ($n -is [System.Management.Automation.Language.CommandParameterAst]) {
    $value = $null
    if ($null -ne $n.Argument) { $value = Describe-Argument $n.Argument }
    return [ordered]@{ kind = 'parameter'; text = $n.Extent.Text; name = $n.ParameterName; argument = $value; start = $n.Extent.StartOffset; end = $n.Extent.EndOffset }
  }
  if ($n -is [System.Management.Automation.Language.StringConstantExpressionAst] -or
      ($n -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $n.NestedExpressions.Count -eq 0) -or
      $n -is [System.Management.Automation.Language.ConstantExpressionAst]) {
    return [ordered]@{ kind = 'literal'; text = $n.Extent.Text; value = [string]$n.Value; start = $n.Extent.StartOffset; end = $n.Extent.EndOffset }
  }
  if ($n -is [System.Management.Automation.Language.VariableExpressionAst] -and
      $n.VariablePath.UserPath -in @('true', 'false')) {
    return [ordered]@{ kind = 'literal'; text = $n.Extent.Text; value = $n.VariablePath.UserPath; start = $n.Extent.StartOffset; end = $n.Extent.EndOffset }
  }
  $described = [ordered]@{ kind = 'dynamic'; text = $n.Extent.Text; start = $n.Extent.StartOffset; end = $n.Extent.EndOffset }
  if ($n -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { $described.scriptBlock = $true }
  if ($n -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    $constants = @($n.Elements | Where-Object { $_ -is [System.Management.Automation.Language.StringConstantExpressionAst] })
    $described.elements = @($constants | ForEach-Object { [string]$_.Value })
    if ($constants.Count -ne $n.Elements.Count) { $described.partial = $true }
  }
  return $described
}
$commands = @(
  $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object {
      [ordered]@{
        name = $_.GetCommandName()
        text = $_.Extent.Text
        piped = $_.Parent -is [System.Management.Automation.Language.PipelineAst] -and $_.Parent.PipelineElements.IndexOf($_) -gt 0
        pipedVariable = $_.Parent -is [System.Management.Automation.Language.PipelineAst] -and
          $_.Parent.PipelineElements[0] -is [System.Management.Automation.Language.CommandExpressionAst] -and
          $_.Parent.PipelineElements[0].Find({ param($inner) $inner -is [System.Management.Automation.Language.VariableExpressionAst] -or
            $inner -is [System.Management.Automation.Language.SubExpressionAst] }, $true) -ne $null
        arguments = @($_.CommandElements | ForEach-Object { Describe-Argument $_ })
      }
    }
)
$redirections = @(
  $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FileRedirectionAst] }, $true) |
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
function Test-ImpureConversion($n) {
  if ($n -is [System.Management.Automation.Language.TypeConstraintAst]) { return -not (Test-PureType $n.TypeName) }
  if ($n -isnot [System.Management.Automation.Language.BinaryExpressionAst] -or $n.Operator -notin @('As', 'Is', 'IsNot')) { return $false }
  $constant = $n.Right -is [System.Management.Automation.Language.TypeExpressionAst]
  # -is and -isnot only test a constant, resolved type; -as converts, so its type must be a value type.
  if ($n.Operator -ne 'As') { return -not $constant -or $null -eq $n.Right.TypeName.GetReflectionType() }
  -not $constant -or -not (Test-PureType $n.Right.TypeName)
}
# Variables that change how later commands bind or run; a string naming one reaches it through the variable cmdlets or drive.
$bindingVariables = '(?i)psdefaultparametervalues|psmoduleautoloadingpreference|executioncontext|psemailserver'
function Test-BindingVariable($n) {
  ($n -is [System.Management.Automation.Language.VariableExpressionAst] -and $n.VariablePath.UserPath -match $bindingVariables) -or
  ($n -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $n.Value -match $bindingVariables)
}
# A drive- or provider-qualified variable ($C:x, $alias:x, $function:x, braced or not) reads or writes through that provider.
# Scope modifiers are not drive-qualified, so only env stays ordinary; workflow: parses as a drive outside a workflow.
# A script that maps or removes a drive anywhere can point env: at a filesystem, so there every drive-qualified variable refuses.
$mutatesDrive = $null -ne $ast.Find({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and
  ($n.GetCommandName() -split '\\\\')[-1] -in @('new-psdrive', 'remove-psdrive', 'ndr', 'rdr', 'mount') }, $true)
function Test-ProviderVariable($n) {
  $n -is [System.Management.Automation.Language.VariableExpressionAst] -and $n.VariablePath.IsDriveQualified -and
    ($mutatesDrive -or $n.VariablePath.DriveName -notin @('env', 'variable', 'global', 'local', 'script', 'private', 'using'))
}
function Test-MemberTarget($n) {
  $null -ne $n -and $n.Find({ param($inner) $inner -is [System.Management.Automation.Language.MemberExpressionAst] }, $true)
}
$unsupported = @(
  $ast.FindAll({ param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -or
    $n -is [System.Management.Automation.Language.UsingStatementAst] -or
    $n -is [System.Management.Automation.Language.TypeDefinitionAst] -or
    (Test-ImpureConversion $n) -or
    (Test-BindingVariable $n) -or
    (Test-ProviderVariable $n) -or
    ($n -is [System.Management.Automation.Language.AssignmentStatementAst] -and (Test-MemberTarget $n.Left)) -or
    ($n -is [System.Management.Automation.Language.UnaryExpressionAst] -and
      $n.TokenKind -in @('PlusPlus', 'MinusMinus', 'PostfixPlusPlus', 'PostfixMinusMinus') -and (Test-MemberTarget $n.Child))
  }, $true) | ForEach-Object { if (Test-ProviderVariable $_) { 'ProviderVariable' } else { $_.GetType().Name } }
)
$members = @(
  $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true) |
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
function Get-LiteralAssignments($scriptAst) {
  if ($scriptAst.ParamBlock -or $scriptAst.DynamicParamBlock -or $scriptAst.BeginBlock -or $scriptAst.ProcessBlock -or $scriptAst.CleanBlock -or
      $scriptAst.ScriptRequirements -or
      -not $scriptAst.EndBlock.Unnamed -or $scriptAst.EndBlock.Traps.Count) { return }
  # Some automatic variables exist only in a specific execution context.
  $contextVariables = @('args', 'ConsoleFileName', 'event', 'eventargs', 'eventsubscriber', 'foreach', 'input',
    'lastexitcode', 'matches', 'myinvocation', 'nestedpromptlevel', 'ofs', 'psboundparameters', 'pscmdlet',
    'pscommandpath', 'psdebugcontext', 'psitem', 'psscriptroot', 'pssenderinfo', 'sender', 'stacktrace', 'switch', 'this', '_')
  $assignments = @()
  $sawCommand = $false
  foreach ($statement in $scriptAst.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.AssignmentStatementAst] -and -not $sawCommand) {
      if ($statement.Operator -ne 'Equals' -or $statement.Left -isnot [System.Management.Automation.Language.VariableExpressionAst] -or
          $statement.Right -isnot [System.Management.Automation.Language.CommandExpressionAst] -or
          $statement.Right.Expression -isnot [System.Management.Automation.Language.StringConstantExpressionAst] -or
          $statement.Right.Redirections.Count -or -not $statement.Left.VariablePath.IsUnqualified) { return }
      $name = $statement.Left.VariablePath.UserPath
      if ($name -cnotmatch '^[a-zA-Z_][a-zA-Z_0-9]*$' -or $name -in $initialVariables -or $name -in $contextVariables) { return }
      $assignments += [ordered]@{ start = $statement.Extent.StartOffset; end = $statement.Extent.EndOffset;
        name = $name; value = $statement.Right.Expression.Value }
      continue
    }
    if ($statement -isnot [System.Management.Automation.Language.PipelineAst] -or $statement.PipelineElements.Count -ne 1 -or $statement.Background) { return }
    $single = $statement.PipelineElements[0]
    if ($single -isnot [System.Management.Automation.Language.CommandAst] -or
        $single.InvocationOperator -ne 'Unknown' -or $single.Redirections.Count) { return }
    $sawCommand = $true
  }
  if ($sawCommand) { return $assignments }
}
[ordered]@{
  errors = @($errors | ForEach-Object { $_.Message })
  commands = $commands
  redirections = $redirections
  unsupported = $unsupported
  members = $members
  literalAssignments = @(Get-LiteralAssignments $ast)
} | ConvertTo-Json -Depth 16 -Compress
`.replace(/^[ \t]*#.*\n/gm, "").replace(/^[ \t]+/gm, "");
}

// Reads stdin as UTF-8 regardless of the console code page, keeping a leading byte-order mark as command text.
export const POWER_SHELL_AST_PARSER = powerShellAstParser("[System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false).ReadToEnd()");

/** A contained parser reads its text from this file in its own HOME, so the text never counts against its command line. */
export const PARSER_TEXT_FILE = "command.txt";

/** Parses the text that was put in the parser's HOME before its container started. */
export function containedPowerShellAstParser(): string {
  // Decoding the bytes keeps a leading byte-order mark as command text.
  return powerShellAstParser(`[System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes("$env:USERPROFILE\\${PARSER_TEXT_FILE}"))`);
}
