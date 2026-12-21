import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatMessagesPreview,
  matchesCwdFilter,
  parseJsonLine,
  readBoundedTail,
  readFirstLine,
  resolveSafeRealpath,
  splitLfLines,
  summarizeContentBlocks,
  toIsoOrNull,
} from './cli-utils.mjs';

export function resolvePiProfiles({ piBin = 'pi', piAgentDir = path.join(os.homedir(), '.pi', 'agent'), piProfiles = {} } = {}) {
  const map = new Map();
  map.set('default', { name: 'default', bin: piBin || 'pi', agentDir: piAgentDir });
  for (const [name, cfg] of Object.entries(piProfiles || {})) {
    if (!name || !cfg || typeof cfg !== 'object') continue;
    map.set(name, {
      name,
      bin: cfg.bin || piBin || 'pi',
      agentDir: cfg.agentDir || piAgentDir,
    });
  }
  return map;
}

export function selectPiProfiles(profilesMap, profileFilter) {
  if (!profileFilter) return [...profilesMap.values()];
  const found = profilesMap.get(profileFilter);
  if (!found) {
    throw new Error(`Unknown pi profile "${profileFilter}". Available profiles: ${[...profilesMap.keys()].join(', ')}`);
  }
  return [found];
}

function scanProfileSessionFiles(profile) {
  const sessionsRoot = path.join(profile.agentDir, 'sessions');
  if (!profile.agentDir || !fs.existsSync(sessionsRoot)) return [];
  const results = [];
  let cwdDirs;
  try {
    cwdDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const d of cwdDirs) {
    if (!d.isDirectory() || d.isSymbolicLink()) continue;
    const subDir = path.join(sessionsRoot, d.name);
    let files;
    try {
      files = fs.readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith('.jsonl')) continue;
      const fullPath = path.join(subDir, f.name);
      const safePath = resolveSafeRealpath(sessionsRoot, fullPath);
      if (!safePath) continue;
      try {
        const st = fs.statSync(safePath);
        results.push({ profile, sessionsRoot, filePath: safePath, fileName: f.name, mtimeMs: st.mtimeMs });
      } catch {
        // skip unreadable file
      }
    }
  }
  return results;
}

function parseSessionHeader(filePath, sessionsRoot) {
  try {
    const first = readFirstLine(filePath, { rootDir: sessionsRoot });
    const parsed = parseJsonLine(first);
    if (parsed && parsed.type === 'session' && parsed.id) {
      return {
        id: String(parsed.id),
        cwd: parsed.cwd ? String(parsed.cwd) : null,
        timestamp: parsed.timestamp ? String(parsed.timestamp) : null,
      };
    }
  } catch {
    // ignore malformed header
  }
  return null;
}

export function listPiSessions({ profilesMap, profileFilter, cwd, limit = 15 } = {}) {
  const selected = selectPiProfiles(profilesMap, profileFilter);
  const candidates = [];
  for (const profile of selected) {
    candidates.push(...scanProfileSessionFiles(profile));
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions = [];
  const seen = new Set();
  for (const c of candidates) {
    const hdr = parseSessionHeader(c.filePath, c.sessionsRoot);
    if (!hdr) continue;
    if (!matchesCwdFilter(hdr.cwd, cwd)) continue;
    const dedupKey = `${c.profile.name}:${hdr.id}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    sessions.push({
      id: hdr.id,
      profile: c.profile.name,
      title: path.basename(hdr.cwd || c.fileName),
      status: 'idle',
      cwd: hdr.cwd,
      updated_at: toIsoOrNull(c.mtimeMs),
      created_at: toIsoOrNull(hdr.timestamp),
    });
    if (sessions.length >= limit) break;
  }
  return {
    target: 'pi',
    profiles: selected.map((p) => p.name),
    count: sessions.length,
    sessions,
  };
}

export function findPiSession({ profilesMap, profileFilter, session_id } = {}) {
  const selected = selectPiProfiles(profilesMap, profileFilter);
  const all = [];
  for (const profile of selected) {
    all.push(...scanProfileSessionFiles(profile));
  }
  // Check filename suffix matches first to avoid reading every header.
  all.sort((a, b) => {
    const aHit = a.fileName.endsWith(`_${session_id}.jsonl`) ? 1 : 0;
    const bHit = b.fileName.endsWith(`_${session_id}.jsonl`) ? 1 : 0;
    return bHit - aHit || b.mtimeMs - a.mtimeMs;
  });
  const matches = [];
  const seenProfiles = new Set();
  for (const c of all) {
    if (seenProfiles.has(c.profile.name)) continue;
    const hdr = parseSessionHeader(c.filePath, c.sessionsRoot);
    if (hdr && hdr.id === session_id) {
      seenProfiles.add(c.profile.name);
      matches.push({ profile: c.profile, sessionsRoot: c.sessionsRoot, filePath: c.filePath, header: hdr, mtimeMs: c.mtimeMs });
      if (profileFilter) break;
    }
  }
  if (matches.length > 1) {
    const names = matches.map((m) => m.profile.name).join(', ');
    throw new Error(`Ambiguous pi session "${session_id}" found in multiple profiles (${names}); pass "profile" explicitly.`);
  }
  return matches[0] || null;
}

export function readPiSession({ filePath, sessionsRoot, header, lastN = 8, maxChars = 8000, scrubOpts = {} } = {}) {
  const safePath = resolveSafeRealpath(sessionsRoot, filePath);
  if (!safePath) return { messages: [], transcript: '', truncated: false };
  const tail = readBoundedTail(safePath, { rootDir: sessionsRoot, maxBytes: 2 * 1024 * 1024 });
  const lines = splitLfLines(tail.text);
  const messages = [];
  let sessionName = null;
  for (const line of lines) {
    const rec = parseJsonLine(line);
    if (!rec) continue;
    if (rec.type === 'session_info' && rec.name) sessionName = String(rec.name);
    if (rec.type === 'message' && rec.message) {
      const msg = rec.message;
      const role = msg.role || 'message';
      let text = summarizeContentBlocks(msg.content);
      if (role === 'toolResult' && msg.toolName && !text) text = `[toolResult:${msg.toolName}]`;
      if (role === 'assistant' && !text && msg.errorMessage) text = `[error] ${msg.errorMessage}`;
      if (!text.trim()) continue;
      messages.push({
        role,
        timestamp: toIsoOrNull(rec.timestamp || msg.timestamp),
        text,
      });
    }
  }
  const recent = messages.slice(-lastN);
  return {
    sessionName,
    cwd: header?.cwd || null,
    truncated: tail.truncated,
    messages: recent,
    transcript: formatMessagesPreview(recent, { maxChars, scrubOpts }),
  };
}
