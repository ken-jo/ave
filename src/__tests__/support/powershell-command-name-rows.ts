/** Unicode characters the native parser reads as a separator and this lexer does not. */
export const POWERSHELL_UNICODE_SEPARATORS = ["\u0085", "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007",
  "\u2008", "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000"];

/** Spellings the native parser reads as a protected write; the decision reads each name the same way or takes the analysis limit. */
export const POWERSHELL_COMMAND_NAME_ROWS = [
  "Set-Content .git/config x", "set-content .git/config x", "SET-CONTENT .git/config x", "Microsoft.PowerShell.Management\\Set-Content .git/config x",
  "& 'Set-Content' .git/config x", "& \"Set-Content\" .git/config x", ". 'Set-Content' .git/config x", "sc .git/config x", "rm .git/config",
  "Set-C`ontent .git/config x", "Remove-It`em .git/config", "Rem`ove-Item .git/config", "r`m .git/config", "d`el .git/config",
  "Microsoft.PowerShell.Management\\Remove-It`em .git/config", "& \"Rem`ove-Item\" .git/config", "& 'Rem`ove-Item' .git/config",
  "Remove-PS`Drive`t x", "Set\u2013Content .git/config x", "Set\u2014Content .git/config x", "Set\u2015Content .git/config x",
  "& \"Set\u2013Content\" .git/config x", "Get-Content a`b.txt", "Set-C`\nontent .git/config x",
  "Write-Output $(Set-C`ontent .git/config x)", "Write-Output (Rem`ove-Item .git/config)", "Write-Output \"$(Remove-It`em .git/config)\"",
  "Rem'ove'-Item .git/config", "Re'move-I'tem .git/config", "Remove-I''tem .git/config", "Remove-Item'' .git/config",
  "Remove-Item'' .git/config; Write-Output \"`a\"", "Write-Output 1;\u00a0Set-Content .git/config x", "Write-Output x\u00a0|\u00a0Out-File .git/config",
  ...POWERSHELL_UNICODE_SEPARATORS.map((separator) => `Set-Content${separator}.git/config x`),
];
