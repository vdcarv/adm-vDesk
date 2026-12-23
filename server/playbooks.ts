import crypto from 'crypto';
import type {
  PlaybookDefinition,
  PlaybookParamDef,
  PlaybookResultStatus,
  PlaybookRunRecord,
  PlaybookRunResult,
} from '../shared/protocol.ts';
import { db } from './db.ts';

db.exec(`
  CREATE TABLE IF NOT EXISTS playbooks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    requires_elevation INTEGER NOT NULL DEFAULT 0,
    disruptive INTEGER NOT NULL DEFAULT 0,
    destructive INTEGER NOT NULL DEFAULT 0,
    timeout_sec INTEGER NOT NULL DEFAULT 60,
    params_json TEXT NOT NULL DEFAULT '[]',
    script TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS playbook_runs (
    id TEXT PRIMARY KEY,
    playbook_id TEXT NOT NULL,
    playbook_name TEXT NOT NULL,
    admin_id TEXT NOT NULL,
    admin_email TEXT NOT NULL,
    admin_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    cancelled INTEGER NOT NULL DEFAULT 0,
    scheduled_for TEXT,
    script_resolved TEXT NOT NULL,
    timeout_sec INTEGER NOT NULL DEFAULT 60,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS playbook_run_results (
    run_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    machine_hostname TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    output_summary TEXT NOT NULL DEFAULT '',
    started_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (run_id, machine_id)
  );
`);

export const BUILTIN_PLAYBOOKS: PlaybookDefinition[] = [
  {
    id: 'builtin-print-spooler',
    name: 'Reiniciar Spooler de Impressão e limpar fila',
    description: 'Para o serviço Spooler, remove trabalhos travados em PRINTERS e reinicia o serviço.',
    builtin: true,
    requiresElevation: true,
    disruptive: true,
    destructive: false,
    timeoutSec: 60,
    params: [],
    script:
      'Stop-Service -Name Spooler -Force -ErrorAction Stop; Remove-Item "$env:SystemRoot\\System32\\spool\\PRINTERS\\*" -Force -ErrorAction SilentlyContinue; Start-Service -Name Spooler -ErrorAction Stop; Write-Output "Spooler reiniciado e fila limpa."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-clean-temp',
    name: 'Limpar arquivos temporários e Lixeira',
    description: 'Remove arquivos temporários do usuário/sistema e esvazia a Lixeira sem tocar em documentos.',
    builtin: true,
    requiresElevation: false,
    disruptive: false,
    destructive: false,
    timeoutSec: 90,
    params: [],
    script:
      'Remove-Item "$env:TEMP\\*" -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item "$env:SystemRoot\\Temp\\*" -Recurse -Force -ErrorAction SilentlyContinue; Clear-RecycleBin -Force -ErrorAction SilentlyContinue; Write-Output "Temporários e Lixeira limpos."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-renew-net',
    name: 'Renovar IP e limpar cache DNS',
    description: 'Executa flushdns e renova a concessão DHCP do adaptador ativo.',
    builtin: true,
    requiresElevation: true,
    disruptive: true,
    destructive: false,
    timeoutSec: 60,
    params: [],
    script:
      'ipconfig /flushdns | Out-Null; ipconfig /renew | Out-Null; Write-Output "Cache DNS limpo e IP renovado."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-restart-service',
    name: 'Reiniciar serviço do Windows',
    description: 'Reinicia um serviço específico pelo nome técnico (ex.: wuauserv, Themes, Dnscache).',
    builtin: true,
    requiresElevation: true,
    disruptive: true,
    destructive: false,
    timeoutSec: 60,
    params: [
      { key: 'serviceName', label: 'Nome do serviço', type: 'text', placeholder: 'wuauserv', required: true },
    ],
    script: 'Restart-Service -Name "{{serviceName}}" -Force -ErrorAction Stop; Write-Output "Serviço {{serviceName}} reiniciado."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-kill-process',
    name: 'Encerrar processo por nome',
    description: 'Força o encerramento de todas as instâncias de um processo travado (sem .exe).',
    builtin: true,
    requiresElevation: false,
    disruptive: true,
    destructive: true,
    timeoutSec: 30,
    params: [
      { key: 'processName', label: 'Nome do processo', type: 'text', placeholder: 'OUTLOOK', required: true },
    ],
    script: 'Stop-Process -Name "{{processName}}" -Force -ErrorAction Stop; Write-Output "Processo {{processName}} encerrado."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-disk-check',
    name: 'Verificar espaço em disco e maiores pastas',
    description: 'Lista espaço livre nas unidades e as 5 maiores pastas em C:\\Users.',
    builtin: true,
    requiresElevation: false,
    disruptive: false,
    destructive: false,
    timeoutSec: 90,
    params: [],
    script:
      'Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n="LivreGB";e={[math]::Round($_.Free/1GB,1)}},@{n="UsadoGB";e={[math]::Round($_.Used/1GB,1)}} | Format-Table -AutoSize | Out-String | Write-Output',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-sync-clock',
    name: 'Sincronizar relógio do sistema',
    description: 'Força ressincronização NTP do Windows Time para corrigir erros de certificado/autenticação.',
    builtin: true,
    requiresElevation: true,
    disruptive: false,
    destructive: false,
    timeoutSec: 45,
    params: [],
    script: 'Start-Service w32time -ErrorAction SilentlyContinue; w32tm /resync /force; Write-Output "Relógio sincronizado."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'builtin-reboot-warn',
    name: 'Reiniciar estação com aviso e contagem',
    description: 'Exibe aviso ao colaborador e agenda reinicialização com contagem regressiva.',
    builtin: true,
    requiresElevation: true,
    disruptive: true,
    destructive: true,
    timeoutSec: 30,
    params: [
      { key: 'countdownSec', label: 'Contagem (segundos)', type: 'number', defaultValue: '120', required: true },
    ],
    script:
      'shutdown.exe /r /t {{countdownSec}} /c "A equipe de TI agendou a reinicialização desta estação em {{countdownSec}} segundos. Salve seu trabalho."; Write-Output "Reinicialização agendada em {{countdownSec}}s."',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

export function listPlaybooks(): PlaybookDefinition[] {
  const customRows = db.prepare('SELECT * FROM playbooks ORDER BY created_at DESC').all() as unknown as Array<{
    id: string;
    name: string;
    description: string;
    requires_elevation: number;
    disruptive: number;
    destructive: number;
    timeout_sec: number;
    params_json: string;
    script: string;
    created_at: string;
  }>;
  const custom: PlaybookDefinition[] = customRows.map((r) => {
    let params: PlaybookParamDef[] = [];
    try {
      params = JSON.parse(r.params_json || '[]') as PlaybookParamDef[];
    } catch {
      params = [];
    }
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      builtin: false,
      requiresElevation: r.requires_elevation === 1,
      disruptive: r.disruptive === 1,
      destructive: r.destructive === 1,
      timeoutSec: r.timeout_sec,
      params,
      script: r.script,
      createdAt: r.created_at,
    };
  });
  return [...BUILTIN_PLAYBOOKS, ...custom];
}

export function getPlaybookById(id: string): PlaybookDefinition | null {
  return listPlaybooks().find((p) => p.id === id) || null;
}

export function createCustomPlaybook(params: {
  name: string;
  description?: string;
  script: string;
  requiresElevation?: boolean;
  disruptive?: boolean;
  destructive?: boolean;
  timeoutSec?: number;
  createdBy: string;
}): PlaybookDefinition {
  const id = `pb-${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const timeoutSec = Math.max(10, Math.min(600, Math.round(Number(params.timeoutSec || 60))));
  db.prepare(
    `INSERT INTO playbooks (id, name, description, requires_elevation, disruptive, destructive, timeout_sec, params_json, script, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`
  ).run(
    id,
    params.name.trim(),
    (params.description || '').trim(),
    params.requiresElevation ? 1 : 0,
    params.disruptive ? 1 : 0,
    params.destructive ? 1 : 0,
    timeoutSec,
    params.script,
    params.createdBy,
    now
  );
  return getPlaybookById(id)!;
}

export function deleteCustomPlaybook(id: string): boolean {
  if (id.startsWith('builtin-')) return false;
  const res = db.prepare('DELETE FROM playbooks WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function resolvePlaybookScript(
  playbook: PlaybookDefinition,
  rawParams: Record<string, string | number> = {}
): { script: string; error?: string } {
  let script = playbook.script;
  for (const def of playbook.params) {
    const raw = String(rawParams[def.key] ?? def.defaultValue ?? '').trim();
    if (def.required && !raw) {
      return { script: '', error: `Parâmetro obrigatório ausente: ${def.label}.` };
    }
    if (def.type === 'number') {
      const n = Math.floor(Number(raw));
      if (!Number.isFinite(n) || n < 10 || n > 86400) {
        return { script: '', error: `${def.label} deve ser um número entre 10 e 86400.` };
      }
      script = script.split(`{{${def.key}}}`).join(String(n));
    } else {
      // Strict safe identifier allowlist to prevent PowerShell command injection
      if (!/^[a-zA-Z0-9._\-\s]{1,80}$/.test(raw)) {
        return { script: '', error: `${def.label} contém caracteres não permitidos.` };
      }
      const cleanVal = raw.replace(/\.exe$/i, '');
      script = script.split(`{{${def.key}}}`).join(cleanVal);
    }
  }
  return { script };
}

export function createPlaybookRun(params: {
  playbook: PlaybookDefinition;
  resolvedScript: string;
  adminId: string;
  adminEmail: string;
  adminName: string;
  targets: Array<{ id: string; hostname: string }>;
  scheduledFor?: string | null;
}): PlaybookRunRecord {
  const id = `run-${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const isScheduled = Boolean(params.scheduledFor && Date.parse(params.scheduledFor) > Date.now() + 5000);
  db.prepare(
    `INSERT INTO playbook_runs (id, playbook_id, playbook_name, admin_id, admin_email, admin_name, status, cancelled, scheduled_for, script_resolved, timeout_sec, created_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL)`
  ).run(
    id,
    params.playbook.id,
    params.playbook.name,
    params.adminId,
    params.adminEmail,
    params.adminName,
    isScheduled ? 'scheduled' : 'running',
    params.scheduledFor || null,
    params.resolvedScript,
    params.playbook.timeoutSec,
    now
  );
  const ins = db.prepare(
    `INSERT INTO playbook_run_results (run_id, machine_id, machine_hostname, status, output_summary, started_at, finished_at)
     VALUES (?, ?, ?, 'pending', '', NULL, NULL)`
  );
  for (const t of params.targets) {
    ins.run(id, t.id, t.hostname);
  }
  return getPlaybookRun(id)!;
}

export function getPlaybookRunInternal(runId: string): {
  run: PlaybookRunRecord;
  resolvedScript: string;
  timeoutSec: number;
} | null {
  const row = db.prepare('SELECT * FROM playbook_runs WHERE id = ?').get(runId) as
    | {
        id: string;
        playbook_id: string;
        playbook_name: string;
        admin_email: string;
        admin_name: string;
        status: PlaybookRunRecord['status'];
        cancelled: number;
        scheduled_for: string | null;
        script_resolved: string;
        timeout_sec: number;
        created_at: string;
        finished_at: string | null;
      }
    | undefined;
  if (!row) return null;
  const resRows = db
    .prepare('SELECT * FROM playbook_run_results WHERE run_id = ? ORDER BY machine_hostname ASC')
    .all(runId) as unknown as Array<{
    machine_id: string;
    machine_hostname: string;
    status: PlaybookResultStatus;
    output_summary: string;
    started_at: string | null;
    finished_at: string | null;
  }>;
  const results: PlaybookRunResult[] = resRows.map((r) => ({
    machineId: r.machine_id,
    machineHostname: r.machine_hostname,
    status: r.status,
    outputSummary: r.output_summary,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }));
  return {
    run: {
      id: row.id,
      playbookId: row.playbook_id,
      playbookName: row.playbook_name,
      adminEmail: row.admin_email,
      adminName: row.admin_name,
      status: row.status,
      cancelled: row.cancelled === 1,
      scheduledFor: row.scheduled_for,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      results,
    },
    resolvedScript: row.script_resolved,
    timeoutSec: row.timeout_sec,
  };
}

export function getPlaybookRun(runId: string): PlaybookRunRecord | null {
  return getPlaybookRunInternal(runId)?.run || null;
}

export function listPlaybookRuns(limit = 30): PlaybookRunRecord[] {
  const rows = db
    .prepare('SELECT id FROM playbook_runs ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, limit))) as unknown as Array<{ id: string }>;
  return rows.map((r) => getPlaybookRun(r.id)).filter((r): r is PlaybookRunRecord => Boolean(r));
}

export function markPlaybookResult(
  runId: string,
  machineId: string,
  status: PlaybookResultStatus,
  outputSummary = ''
): PlaybookRunRecord | null {
  const now = new Date().toISOString();
  const isTerminal = status === 'ok' || status === 'error' || status === 'timeout' || status === 'cancelled' || status === 'offline';
  db.prepare(
    `UPDATE playbook_run_results
     SET status = ?,
         output_summary = ?,
         started_at = COALESCE(started_at, ?),
         finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END
     WHERE run_id = ? AND machine_id = ?`
  ).run(status, outputSummary.slice(0, 1200), now, isTerminal ? 1 : 0, now, runId, machineId);
  recomputeRunStatus(runId);
  return getPlaybookRun(runId);
}

function recomputeRunStatus(runId: string): void {
  const row = db.prepare('SELECT cancelled FROM playbook_runs WHERE id = ?').get(runId) as { cancelled: number } | undefined;
  if (!row) return;
  const rows = db
    .prepare('SELECT status FROM playbook_run_results WHERE run_id = ?')
    .all(runId) as unknown as Array<{ status: PlaybookResultStatus }>;
  const pendingOrRunning = rows.some((r) => r.status === 'pending' || r.status === 'running');
  if (pendingOrRunning) return;
  const okCount = rows.filter((r) => r.status === 'ok').length;
  let finalStatus: PlaybookRunRecord['status'] = 'completed';
  if (row.cancelled === 1) finalStatus = 'cancelled';
  else if (rows.length > 0 && okCount === 0) finalStatus = 'failed';
  else if (okCount < rows.length) finalStatus = 'partial';
  db.prepare('UPDATE playbook_runs SET status = ?, finished_at = ? WHERE id = ?').run(
    finalStatus,
    new Date().toISOString(),
    runId
  );
}

export function cancelPlaybookRun(runId: string): PlaybookRunRecord | null {
  const now = new Date().toISOString();
  db.prepare('UPDATE playbook_runs SET cancelled = 1 WHERE id = ?').run(runId);
  db.prepare(
    `UPDATE playbook_run_results
     SET status = 'cancelled', output_summary = 'Cancelado pelo administrador.', finished_at = ?
     WHERE run_id = ? AND status IN ('pending', 'running')`
  ).run(now, runId);
  recomputeRunStatus(runId);
  return getPlaybookRun(runId);
}

export function getDueScheduledPlaybookRunIds(nowIso = new Date().toISOString()): string[] {
  const rows = db
    .prepare("SELECT id FROM playbook_runs WHERE status = 'scheduled' AND cancelled = 0 AND scheduled_for IS NOT NULL AND scheduled_for <= ?")
    .all(nowIso) as unknown as Array<{ id: string }>;
  return rows.map((r) => r.id);
}
