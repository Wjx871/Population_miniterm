// Inject the read-only PowerShell runner. Importing this file never runs a command.
export const WINDOWS_DUMP_QUERY = String.raw`
$ErrorActionPreference = 'Stop'
$pageFile = @{ status = 'UNAVAILABLE'; count = $null; allocatedMiB = $null; currentMiB = $null }
try {
    $items = @(Get-CimInstance -ClassName Win32_PageFileUsage -ErrorAction Stop)
    $pageFile = @{ status = $(if ($items.Count -eq 0) { 'ABSENT' } else { 'PRESENT' }); count = $items.Count;
      allocatedMiB = [long]($items | Measure-Object AllocatedBaseSize -Sum).Sum;
      currentMiB = [long]($items | Measure-Object CurrentUsage -Sum).Sum }
} catch {}
$localDumps = @{ status = 'UNAVAILABLE'; dumpType = $null; applications = $null }
try {
    $key = 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps'
    $entry = Get-Item -LiteralPath $key -ErrorAction Stop
    $value = $entry.GetValue('DumpType', $null)
    $localDumps = @{ status = 'PRESENT'; dumpType = $(if ($value -is [int] -and $value -in (0,1,2)) { $value } else { $null });
      applications = @(Get-ChildItem -LiteralPath $key -ErrorAction Stop).Count }
} catch [System.Management.Automation.ItemNotFoundException] { $localDumps.status = 'ABSENT' }
@{ pageFile = $pageFile; localDumps = $localDumps } | ConvertTo-Json -Compress -Depth 3
`;

const status = (v) => ['ABSENT', 'PRESENT', 'UNAVAILABLE'].includes(v) ? v : 'UNAVAILABLE';
const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
export async function readWindowsDumpAudit(runPowerShell) {
  let parsed;
  try {
    const result = await runPowerShell(WINDOWS_DUMP_QUERY);
    if (result?.code === 0) parsed = JSON.parse(result.output);
  } catch { /* Lack of permissions or unavailable CIM is evidence, never a clean bill of health. */ }
  const page = parsed?.pageFile;
  const wer = parsed?.localDumps;
  return { pageFile: { status: status(page?.status), count: count(page?.count), allocatedMiB: count(page?.allocatedMiB), currentMiB: count(page?.currentMiB) },
    localDumps: { status: status(wer?.status), dumpType: [0, 1, 2].includes(wer?.dumpType) ? wer.dumpType : null,
      applications: count(wer?.applications) } };
}
