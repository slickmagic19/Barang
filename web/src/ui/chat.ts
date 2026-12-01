// Agent panel: sessions, model/agent pickers, streaming message list,
// @file composer, permission approvals, abort. Renders opencode parts
// generically so it keeps working across server versions — every expander
// always has a body (human fields first, JSON detail fallback, never empty).
import {
  agentStore, loadSessions, createSession, selectSession, deleteSession,
  sendMessage, abortActive, respondPermission, revertMessage, unrevertSession,
  refreshActive, readSettings, writeSettings, deriveSessionChanges, listSelectableModels, applyModelSelection, loadMeta, isFreeModel,
  statusTextFor, messageErrorText, isFreeTierGateError, freeTierGuidance, isModelAccessError, modelAccessGuidance, todoProgress, classifyAttachFile,
  relayActive, relayRouteFor, modelListKey, sessionDisplayTitle, stuckContinueText, relayEchoGuard, isTransientRelayEcho,
  loadCommands, parseSlashCommand, sendCommand, loadSkills,
  compactSession, shareSession, unshareSession, markQuestionAnswered,
  removePermission, restorePermission, removeQuestion, restoreQuestion,
  enqueueFollowUp, queuedFollowUps, removeQueuedFollowUp, drainQueue,
  type ChatMessage, type ChangeEntry, type PendingPermission, type PermissionResponse,
} from '../lib/agent';
import { fsApi } from '../lib/api';
import { barang } from '../lib/transport';
import { el, md, timeAgo, debounce, roundTripChange, parseUnifiedPatch, applyHunkSubset, sliceWindow, truncateText, copyText } from '../lib/util';
import {
  groupParts, messagePlainText, shouldAnimate, isStepMarker, toolLabel, stepDetail,
  activityLabel, groupBucket, fileOpInfo, fileOpsFor, fileOpsTotals, planTurnFiles,
  planTurnActions, nextScrollMode, pickPinnedQuestion, fileCardKey, workedKey, FILE_BATCH_MIN, WORKED_ON_MIN, bucketOf,
  type ChatPart, type FileOpInfo, type StepBucket, type TurnActionPlan,
} from '../lib/chatLayout';
import { iconEl, type IconName } from './icons';
import { RELAY_DISPLAY_NAME } from '../lib/relay';
import { confirmDialog } from './dialog';
import { revealInEditor, openDiffTab, isAbsolutePath, writeTabContent, removeTabFile } from './editor';

export interface ChatHooks {
  toast(msg: string, kind?: 'info' | 'error'): void;
  onOpenSettings?: () => void;
  onOpenPalette?: (prefill?: string) => void;
}

const SKIP_KEYS = new Set(['type', 'tool', 'name', 'state', 'status']);
// Server bookkeeping the user never needs in an expanded step.
const INTERNAL_KEYS = new Set([
  'callID', 'id', 'sessionID', 'messageID', 'partID', 'providerID', 'modelID',
  'time', 'tokens', 'cost', 'metadata',
]);

function humanize(raw: string): string {
  return raw.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'step';
}

function statusClass(state: string): string {
  if (/complete|success|done|finish/i.test(state)) return 'is-ok';
  if (/error|fail|deny|reject/i.test(state)) return 'is-err';
  if (/run|progress|start|pending|wait|ask/i.test(state)) return 'is-run';
  return '';
}

function asText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/** Gather human-readable prose from scalar OR block-array fields
 *  (opencode reasoning parts vary: text/reasoning/content/thinking…,
 *  sometimes as [{type:'text',text}…] blocks or empty strings). */
function collectProse(part: Record<string, unknown>): string {
  const chunks: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.trim()) chunks.push(v.trim());
    } else if (Array.isArray(v)) {
      v.forEach(push);
    } else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const k of ['text', 'thinking', 'reasoning', 'content', 'value', 'message']) push(o[k]);
    }
  };
  for (const k of ['text', 'reasoning', 'content', 'thinking', 'summary', 'message', 'description']) {
    push(part[k]);
  }
  return chunks.join('\n\n');
}

/** Last-resort body content: full JSON dump, or a placeholder when the
 *  part carries literally nothing. Guarantees non-empty expanders. */
function summarizePart(part: Record<string, unknown>): string {
  try {
    const dump = JSON.stringify(part, null, 2);
    if (dump && dump !== '{}') return dump;
  } catch { /* circular — fall through */ }
  return 'No further details for this step.';
}

/** Click-to-open buttons for any file-like paths found in free text. */
function pathLinks(host: HTMLElement, text: string) {
  const seen = new Set<string>();
  const re = /([A-Za-z0-9_@./\\-]+\.[a-z0-9]{1,5})/gi;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = re.exec(text)) && count < 3) {
    const p = m[1].replace(/^[@( "'<]+|[) "'\">.,;:]+$/g, '');
    if (!p || seen.has(p) || !/\.[a-z0-9]{1,5}$/i.test(p) || /^https?:/i.test(p)) continue;
    seen.add(p);
    count++;
    const b = el('button', { class: 'link-btn' }, `Open ${p}`);
    b.prepend(iconEl('external', 12));
    b.onclick = () => revealInEditor(p);
    host.append(b);
  }
}

/** Definition-list of an object's scalar fields (truncated, readable). */
function kvBlock(host: HTMLElement, obj: Record<string, unknown>, skip: Set<string>, maxKeys = 6) {
  const dl = el('dl', { class: 'tool-kv' });
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (skip.has(k) || v === undefined || v === null) continue;
    const t = asText(v);
    if (t === null || t === '' || (typeof v === 'object')) continue;
    dl.append(el('dt', {}, k), el('dd', {}, t.length > 220 ? t.slice(0, 220) + '…' : t));
    if (++n >= maxKeys) break;
  }
  if (n > 0) host.append(dl);
}

/** One step/tool summary line: chevron, state glyph, label. A step that is
 *  still running gets `is-running`, which drives the spinner ring + shimmer. */
function summaryRow(title: string, state: string, icon?: IconName): HTMLElement {
  const cls = statusClass(state);
  const s = el('summary', { class: cls === 'is-run' ? 'is-running' : '' });
  const tw = el('span', { class: 'tw' });
  tw.append(iconEl('chevR', 11));
  if (icon) {
    const glyph = el('span', { class: 'step-ic' });
    glyph.append(iconEl(icon, 13));
    s.append(tw, glyph, el('span', { class: 'tool-name' }, title));
  } else {
    const dot = el('span', { class: `tool-dot ${cls}`.trim() });
    s.append(tw, dot, el('span', { class: 'tool-name' }, title));
  }
  return s;
}

/** Remember which expanders the reader opened, so a stream repaint (which
 *  rebuilds the transcript) does not yank them shut. */
function applyOpenState(det: HTMLDetailsElement, sum: HTMLElement, openKeys?: Set<string>) {
  const key = (sum.textContent || '').trim();
  if (!key) return;
  det.dataset.openKey = key;
  if (openKeys && openKeys.has(key)) {
    det.open = true;
    det.classList.add('is-restored'); // restored, not user-opened: no animation
  }
}

/** Collect the open expanders before a rebuild clears the list. */
function collectOpenKeys(list: HTMLElement): Set<string> {
  const out = new Set<string>();
  list.querySelectorAll('details[data-open-key][open]').forEach((d) => {
    const k = (d as HTMLElement).dataset.openKey;
    if (k) out.add(k);
  });
  return out;
}

/** Mark a freshly rendered row. The transcript is rebuilt on every stream
 *  frame, so only rows the previous paint did NOT show animate in. */
function markNewRow(row: HTMLElement, title: string) {
  const key = title.slice(0, 120);
  if (!suppressAnim && !seenSteps.has(key)) row.classList.add('is-new');
  seenSteps.add(key);
}

/** Qoder-style code chrome: a language label + copy button on every fence.
 *  Self-contained (no hooks): the button reports success on itself. */
function decorateCodeBlocks(host: HTMLElement) {
  host.querySelectorAll('pre.md-code').forEach((node) => {
    const box = node as HTMLElement;
    if (box.querySelector('.md-copy')) return; // already decorated
    const code = box.querySelector('code');
    const lang = (code?.getAttribute('data-lang') || 'text').trim() || 'text';
    const btn = el('button', { class: 'md-copy', title: 'Copy code', type: 'button' }) as HTMLButtonElement;
    btn.append(el('span', { class: 'md-copy-lang' }, lang), iconEl('copy', 12));
    btn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void copyText(code?.textContent ?? '').then((ok) => {
        btn.classList.toggle('is-done', ok);
        btn.title = ok ? 'Copied' : 'Copy failed';
        setTimeout(() => {
          btn.classList.remove('is-done');
          btn.title = 'Copy code';
        }, 1200);
      });
    };
    box.classList.add('has-copy');
    box.append(btn);
  });
}

function renderPart(part: Record<string, unknown>, host: HTMLElement, openKeys?: Set<string>) {
  const type = typeof part.type === 'string' ? part.type : '';
  const lower = type.toLowerCase();

  if (typeof part.text === 'string' && (lower === 'text' || lower === '')) {
    // Long agent outputs are capped: full markdown parse + DOM for MBs of
    // text on every repaint is what freezes the UI on big runs. The full
    // text renders lazily on expand (once).
    const MAX_TEXT = 30000;
    const { text, truncated } = truncateText(part.text, MAX_TEXT);
    const div = el('div', { class: 'msg-md' });
    div.innerHTML = md(text);
    // @path chips inside messages jump to files
    div.querySelectorAll('.md-mention').forEach((n) => {
      const m = (n.textContent || '').slice(1);
      if (/^[A-Za-z0-9_./\\-]+$/.test(m) && /\.[a-z0-9]{1,5}$/i.test(m)) {
        const b = el('button', { class: 'mention-link' }, n.textContent || '');
        b.onclick = () => revealInEditor(m);
        n.replaceWith(b);
      }
    });
    host.append(div);
    decorateCodeBlocks(div);
    if (truncated) {
      const det = el('details', { class: 'tool-row msg-more' }) as HTMLDetailsElement;
      const sum = el('summary', {}, `Show full message (${(part.text.length / 1024).toFixed(0)} KB)`);
      det.append(sum);
      let rendered = false;
      det.ontoggle = () => {
        if (det.open && !rendered) {
          rendered = true;
          const full = el('div', { class: 'msg-md' });
          full.innerHTML = md(part.text as string);
          det.append(full);
        }
      };
      host.append(det);
    }
    return;
  }

  if (lower.includes('reason') || lower.includes('think')) {
    const det = el('details', { class: 'tool-row step-row' });
    const sum = summaryRow('Reasoning', '', 'spark');
    det.append(sum);
    const body = el('div', { class: 'tool-body' });
    const prose = collectProse(part);
    body.append(el('pre', { class: 'tool-pre' }, (prose || summarizePart(part)).slice(0, 3000)));
    det.append(body);
    applyOpenState(det, sum, openKeys);
    markNewRow(det, 'Reasoning');
    host.append(det);
    return;
  }

  // File attachments: images inline (opencode-style), others as chips.
  if (lower === 'file') {
    const view = filePartView(part);
    if (view?.kind === 'image') {
      const img = el('img', { class: 'msg-img', src: view.url, alt: view.name, title: 'Click to expand' }) as HTMLImageElement;
      img.loading = 'lazy';
      img.onclick = () => openLightbox(view.url, view.name);
      host.append(img);
      if (view.name && view.name !== 'file') host.append(el('div', { class: 'msg-img-cap' }, view.name));
    } else {
      const chip = el('div', { class: 'msg-file' });
      chip.append(iconEl('file', 13), el('span', {}, view?.name ?? 'file'));
      host.append(chip);
    }
    return;
  }

  // Tool calls, step markers, file edits, unknown schemas: structured card.
  // The server nests most of the payload under `state` (status/input/output/
  // title/metadata), so read both shapes.
  const stateObj = part.state && typeof part.state === 'object' && !Array.isArray(part.state)
    ? part.state as Record<string, unknown>
    : {};
  const state = typeof part.state === 'string' ? part.state : String(stateObj.status ?? part.status ?? '');
  const titleRaw = String(part.title ?? stateObj.title ?? part.tool ?? part.name ?? humanize(type));
  const input = part.input ?? part.args ?? part.arguments ?? stateObj.input;
  // Qoder-style row title: a verb phrase plus the file/command it touched,
  // never a raw JSON blob.
  const label = toolLabel(String(part.tool ?? part.name ?? '')) ?? humanize(titleRaw);
  const detail = stepDetail(input) || (typeof stateObj.title === 'string' ? stateObj.title : '');
  const title = part.title ? String(part.title) : detail ? `${label} · ${detail}` : label;
  const det = el('details', { class: 'tool-row step-row' });
  const sum = summaryRow(title, state, STEP_ICONS[bucketOf(part as ChatPart)]);
  det.append(sum);

  const body = el('div', { class: 'tool-body' });
  // 1) free-text fields as readable prose
  const prose = asText(part.text ?? part.content ?? part.message ?? part.description ?? stateObj.text);
  if (prose) body.append(el('pre', { class: 'tool-pre' }, prose.slice(0, 3000)));
  // 2) scalar input fields as key/value rows
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    kvBlock(body, input as Record<string, unknown>, new Set(), 6);
  } else if (asText(input)) {
    body.append(el('pre', { class: 'tool-pre' }, (asText(input) as string).slice(0, 1200)));
  }
  // 3) output / result / error payloads (what the tool actually produced)
  const output = part.output ?? part.result ?? part.error
    ?? stateObj.output ?? stateObj.result ?? stateObj.error;
  if (output !== undefined) {
    const t = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
    if (t && t.trim()) body.append(el('pre', { class: 'tool-pre' }, t.slice(0, 3000)));
  }
  // 4) remaining scalar fields (never show a totally empty card)
  kvBlock(body, part, new Set([...SKIP_KEYS, ...INTERNAL_KEYS, 'state', 'text', 'content', 'message', 'description', 'reasoning', 'input', 'args', 'arguments', 'output', 'result', 'error', 'title']), 6);
  if (!body.children.length) {
    body.append(el('pre', { class: 'tool-pre' }, summarizePart(part).slice(0, 2000)));
  }
  // 5) file paths become open-in-editor links
  try {
    pathLinks(body, JSON.stringify(part).slice(0, 4000));
  } catch { /* noop */ }
  det.append(body);
  applyOpenState(det, sum, openKeys);
  markNewRow(det, title);
  host.append(det);
}

function isReasoningPart(p: { type?: unknown }): boolean {
  const t = typeof p.type === 'string' ? p.type.toLowerCase() : '';
  return t.includes('reason') || t.includes('think');
}

function isActivityPart(p: { type?: unknown }): boolean {
  const t = typeof p.type === 'string' ? p.type.toLowerCase() : '';
  if (!t || t === 'text') return false; // prose always stays
  if (t.includes('reason') || t.includes('think')) return false; // own toggle
  if (t.includes('permission')) return false; // approval history stays
  if (t === 'file') return false; // attachments render inline (own branch)
  return true; // tool calls, edits, step markers…
}

/** Row glyph per activity bucket (Qoder activity rows lead with an icon). */
const STEP_ICONS: Record<StepBucket, IconName> = {
  file: 'file', terminal: 'prompt', search: 'search', edit: 'pencil', other: 'compass',
};
const STATE_TEXT: Record<string, string> = { applied: 'Applied', running: 'Running', failed: 'Failed' };

/** One folded activity row ("Explored 3 files, 5 terminals") that expands into
 *  the individual tool rows — Qoder's transcript centerpiece. */
function activityBlock(parts: ChatPart[], openKeys?: Set<string>): HTMLElement {
  const bucket = groupBucket(parts);
  const label = activityLabel(parts);
  const det = el('details', { class: 'tool-row step-block' }) as HTMLDetailsElement;
  const sum = el('summary', {});
  const tw = el('span', { class: 'step-chev' });
  tw.append(iconEl('chevR', 11));
  const glyph = el('span', { class: `step-ic is-${bucket}` });
  glyph.append(iconEl(STEP_ICONS[bucket], 13));
  sum.append(tw, glyph, el('span', { class: 'step-label' }, label));
  det.append(sum);
  const body = el('div', { class: 'tool-body step-body' });
  for (const p of parts) renderPart(p as Record<string, unknown>, body, openKeys);
  det.append(body);
  applyOpenState(det, sum, openKeys);
  markNewRow(det, label);
  return det;
}

/** Qoder file card: extension badge · name · +N -M · A/M · state. */
function fileCard(info: FileOpInfo): HTMLElement {
  const card = el('button', { class: 'file-op', title: `${info.path} — open file`, type: 'button' }) as HTMLButtonElement;
  card.append(el('span', { class: `file-op-ext ext-${info.ext.toLowerCase()}` }, info.ext));
  card.append(el('span', { class: 'file-op-name' }, info.name));
  const stat = el('span', { class: 'file-op-stat' });
  if (info.added) stat.append(el('span', { class: 'file-op-add' }, `+${info.added}`));
  if (info.removed) stat.append(el('span', { class: 'file-op-del' }, `-${info.removed}`));
  stat.append(el('span', { class: `file-op-letter is-${info.letter}` }, info.letter));
  stat.append(el('span', { class: 'file-op-state' }, STATE_TEXT[info.state] ?? 'Applied'));
  card.append(stat);
  card.onclick = () => revealInEditor(info.path);
  return card;
}

/** One row inside the "N Files Changed" card (badge · name · +add -del · M). */
function fileChangeRow(info: FileOpInfo): HTMLElement {
  const row = el('button', { class: 'fc-row', title: `${info.path} — open file`, type: 'button' }) as HTMLButtonElement;
  row.append(el('span', { class: `fc-ext ext-${info.ext.toLowerCase()}` }, info.ext));
  row.append(el('span', { class: 'fc-name' }, info.name));
  const stat = el('span', { class: 'fc-stat' });
  if (info.added) stat.append(el('span', { class: 'fc-add' }, `+${info.added}`));
  if (info.removed) stat.append(el('span', { class: 'fc-del' }, `-${info.removed}`));
  stat.append(el('span', { class: `fc-letter is-${info.letter}` }, info.letter));
  row.append(stat);
  row.onclick = () => revealInEditor(info.path);
  return row;
}

/** Consecutive file edits: one or two render as cards, longer runs fold into
 *  Qoder's "N Files Changed" card (+742 -255 header, rows, collapse chevron). */
function fileOpsBlock(parts: ChatPart[], collapsed: Set<string>): HTMLElement {
  const holder = el('div', { class: 'file-ops' });
  const infos = fileOpsFor(parts); // one row per file, stats merged
  if (infos.length < FILE_BATCH_MIN) {
    holder.append(...infos.map(fileCard));
    return holder;
  }
  const totals = fileOpsTotals(infos);
  const key = fileCardKey(infos);
  const card = el('div', { class: `file-changes${collapsed.has(key) ? ' is-collapsed' : ''}` });
  const head = el('div', { class: 'file-changes-head' });
  const glyph = el('span', { class: 'file-changes-icon' });
  glyph.append(iconEl('file', 13));
  head.append(glyph, el('span', { class: 'file-changes-title' }, `${infos.length} Files Changed`));
  // Totals only when the server carried line data (never a fake +0 -0).
  const totalsEl = el('span', { class: 'fc-totals' });
  if (totals.added) totalsEl.append(el('span', { class: 'fc-add' }, `+${totals.added}`));
  if (totals.removed) totalsEl.append(el('span', { class: 'fc-del' }, `-${totals.removed}`));
  if (totalsEl.children.length) head.append(totalsEl);
  const wrap = el('div', { class: 'file-changes-wrap' });
  const list = el('div', { class: 'file-changes-list' });
  list.append(...infos.map(fileChangeRow));
  wrap.append(list);
  // Footer chevron (Qoder): the card collapses from the bottom-right corner.
  const more = el('button', { class: 'file-changes-more', title: 'Show all changed files', type: 'button' }) as HTMLButtonElement;
  more.append(iconEl('chevD', 14));
  const toggle = () => {
    const next = !card.classList.contains('is-collapsed');
    card.classList.toggle('is-collapsed', next);
    if (next) collapsed.add(key);
    else collapsed.delete(key);
    more.title = next ? 'Show all changed files' : 'Collapse changed files';
  };
  more.onclick = toggle;
  head.onclick = toggle;
  card.append(head, wrap, more);
  markNewRow(card, key);
  holder.append(card);
  return holder;
}

/** One step group: reasoning rows first, then the single call or a folded
 *  activity row for the rest. */
function stepsBlock(parts: ChatPart[], openKeys?: Set<string>): HTMLElement {
  const holder = el('div', { class: 'step-group' });
  const reasoning = parts.filter((p) => isReasoningPart(p));
  const tools = parts.filter((p) => !isReasoningPart(p));
  for (const p of reasoning) renderPart(p as Record<string, unknown>, holder, openKeys);
  if (tools.length === 1) renderPart(tools[0] as Record<string, unknown>, holder, openKeys);
  else if (tools.length > 1) holder.append(activityBlock(tools, openKeys));
  return holder;
}

/** Qoder's turn-level summary: "Worked on 104 actions ›" — one line, expanding
 *  into every step of the run instead of listing each call inline. */
function workedBlock(plan: TurnActionPlan, openKeys?: Set<string>): HTMLElement {
  const det = el('details', { class: 'tool-row step-block worked-block' }) as HTMLDetailsElement;
  const sum = el('summary', {});
  sum.append(el('span', { class: 'worked-label' }, `Worked on ${plan.total} action${plan.total === 1 ? '' : 's'}`));
  const chev = el('span', { class: 'step-chev' });
  chev.append(iconEl('chevR', 13));
  sum.append(chev);
  det.append(sum);
  const body = el('div', { class: 'tool-body step-body worked-body' });
  for (const group of plan.groups) body.append(...stepsBlock(group, openKeys).childNodes);
  det.append(body);
  applyOpenState(det, sum, openKeys);
  markNewRow(det, workedKey(plan));
  return det;
}

/** Classify a file part for inline rendering: images show as thumbnails
 *  (opencode-style), anything else as a file chip. Pure (smoke-probed). */
export function filePartView(part: Record<string, unknown>):
  | { kind: 'image'; url: string; name: string }
  | { kind: 'file'; name: string }
  | null {
  if (!part || typeof part !== 'object') return null;
  if (String(part.type ?? '').toLowerCase() !== 'file') return null;
  const name = String(part.filename ?? (part as { name?: unknown }).name ?? 'file');
  const mime = String(part.mime ?? '');
  const url = String(part.url ?? '');
  const isImg = mime.toLowerCase().startsWith('image/') &&
    (/^data:image\/[a-z+]+;base64,/.test(url) || /^https?:\/\//i.test(url));
  if (isImg) return { kind: 'image', url, name };
  if (name) return { kind: 'file', name };
  return null;
}

// ---- Image lightbox (Cursor-style) ---------------------------------------
// Clicking any chat/composer image opens it fullscreen: backdrop, Esc, or
// the close button dismisses. Single instance — opening another replaces.

let lightboxOverlay: HTMLElement | null = null;
let lightboxKeyHandler: ((e: KeyboardEvent) => void) | null = null;

/** Dismiss the lightbox if open. Exported for smoke. */
export function closeLightbox() {
  if (lightboxKeyHandler) {
    document.removeEventListener('keydown', lightboxKeyHandler);
    lightboxKeyHandler = null;
  }
  if (lightboxOverlay) {
    lightboxOverlay.remove();
    lightboxOverlay = null;
  }
}

/** Open an image fullscreen. Exported for smoke. */
export function openLightbox(src: string, name?: string) {
  if (!src) return;
  closeLightbox();
  const overlay = el('div', { class: 'lightbox-overlay' });
  const fig = el('figure', { class: 'lightbox-fig' });
  const img = el('img', { class: 'lightbox-img', src, alt: name || 'image' }) as HTMLImageElement;
  fig.append(img);
  if (name) fig.append(el('figcaption', { class: 'lightbox-cap' }, name));
  const x = el('button', { class: 'icon-btn lightbox-x', title: 'Close (Esc)' }) as HTMLButtonElement;
  x.append(iconEl('x', 15));
  overlay.append(fig, x);
  document.body.append(overlay);
  requestAnimationFrame(() => overlay.classList.add('open'));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeLightbox();
  };
  lightboxKeyHandler = onKey;
  document.addEventListener('keydown', onKey);
  x.onclick = () => closeLightbox();
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeLightbox();
  });
  lightboxOverlay = overlay;
}

/** History cursor math (opencode-style): idx -1 = current draft at the
 *  bottom, 0..len-1 = entries oldest-first. Pure (smoke-probed). */
export function stepHistory(len: number, idx: number, dir: 'up' | 'down'): number {
  if (len <= 0) return -1;
  if (dir === 'up') return idx <= 0 ? (idx === 0 ? 0 : len - 1) : idx - 1;
  return idx < 0 ? -1 : idx + 1 >= len ? -1 : idx + 1;
}

const HIST_KEY = 'barang:composer-history-v1';
const HIST_MAX = 100;

function loadHist(): string[] {
  try {
    const raw = localStorage.getItem(HIST_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x).slice(-HIST_MAX) : [];
  } catch {
    return [];
  }
}

// Composer history (opencode-style ↑↓): every submitted prompt/command,
// newest last, persisted across restarts. Navigation state is per composer
// (single composer instance in the app).
let histList: string[] = loadHist();
let histIdx = -1;
let histDraft = '';

/** Record a submitted composer line (test seam: smoke drives the real fn). */
export function pushComposerHist(text: string) {
  const t = String(text ?? '').trim();
  if (!t) return;
  if (histList[histList.length - 1] !== t) {
    histList.push(t);
    if (histList.length > HIST_MAX) histList = histList.slice(-HIST_MAX);
    try {
      localStorage.setItem(HIST_KEY, JSON.stringify(histList));
    } catch { /* private mode */ }
  }
  histIdx = -1;
}

function diffStatus(d: ChangeEntry): { label: string; cls: string; icon: 'plus' | 'trash' | 'pencil' } {
  if (d.status === 'added') return { label: 'Added', cls: 'is-added', icon: 'plus' };
  if (d.status === 'deleted') return { label: 'Deleted', cls: 'is-deleted', icon: 'trash' };
  return { label: 'Modified', cls: 'is-modified', icon: 'pencil' };
}

/** Open a change for review: verified side-by-side when the session patch
 *  still applies to the current file, whole-file view for fresh writes,
 *  colored patch modal otherwise. Never shows wrong content. */
async function openChangeReview(d: ChangeEntry, hooks: ChatHooks) {
  let current: string;
  try {
    const f = await fsApi.read(d.rel);
    if (f.binary) {
      hooks.toast(`${d.rel} is binary — no diff preview.`, 'error');
      return;
    }
    current = f.content ?? '';
  } catch (e) {
    // Unreadable (moved/deleted/out-of-root) — the patch alone still reviews.
    if (d.patch) openPatchModal(d.rel, d.patch, 'Current file is unreadable — showing the session patch.');
    else hooks.toast(`Cannot open change: ${(e as Error).message}`, 'error');
    return;
  }
  if (d.kind === 'write' || !d.patch) {
    await openDiffTab(d.rel, '', current);
    return;
  }
  const before = roundTripChange(current, d.patch);
  if (before === null) {
    openPatchModal(d.rel, d.patch, 'The file changed since this edit — showing the session patch instead of a side-by-side.');
  } else {
    await openDiffTab(d.rel, before, current);
  }
}

/** Fallback review: the raw session patch, syntax-tinted, with an Open File jump. */
function openPatchModal(file: string, patch: string, note?: string) {
  const overlay = el('div', { class: 'patch-overlay' });
  const dialog = el('div', { class: 'patch-modal', role: 'dialog', 'aria-label': `Patch for ${file}` });
  const head = el('div', { class: 'patch-head' });
  head.append(el('span', { class: 'patch-title' }, file));
  const btnClose = el('button', { class: 'icon-btn', title: 'Close (Esc)' }) as HTMLButtonElement;
  btnClose.append(iconEl('x', 15));
  head.append(btnClose);
  const body = el('div', { class: 'patch-body' });
  if (note) body.append(el('p', { class: 'patch-note' }, note));
  const pre = el('pre', { class: 'patch-pre' });
  pre.innerHTML = patch
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split('\n')
    .map((l) => {
      const cls = /^\+[^+]/.test(l) || l === '+' ? 'patch-add' : /^-[^-]/.test(l) || l === '-' ? 'patch-del' : /^@@/.test(l) ? 'patch-hunk' : 'patch-ctx';
      return `<span class="${cls}">${l || ' '}</span>`;
    })
    .join('\n');
  body.append(pre);
  const foot = el('div', { class: 'patch-foot' });
  const btnOpen = el('button', { class: 'btn btn-sm' }, 'Open file');
  btnOpen.onclick = () => {
    close();
    revealInEditor(file);
  };
  foot.append(btnOpen);
  dialog.append(head, body, foot);
  overlay.append(dialog);
  document.body.append(overlay);
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  btnClose.onclick = close;
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
}

// Tracks run completion for the "changed N files" toast.
let prevBusy = false;
// Sessions the user collapsed in Changes (new sessions default open).
const changesCollapsed = new Set<string>();

// Review state (Cursor-style Keep/Reject, per session — survives repaints
// like questStep; a fresh agent edit re-pends its file automatically).
// reviewedFp: `${sessionId}|${rel}` -> fingerprint of the reviewed change.
// rejectedHunks: `${sessionId}|${rel}|${fp}` -> rejected hunk indices.
// beforeCache: same key -> pristine pre-edit content (rejects recompute
// from this base, so multi-hunk rejects stay order-independent).
// expandedRows: `${sessionId}|${rel}` currently showing its hunks.
const reviewedFp = new Map<string, string>();
const rejectedHunks = new Map<string, Set<number>>();
const beforeCache = new Map<string, string>();
const expandedRows = new Set<string>();

/** Fingerprint of one derived change (a re-edit — even a byte-identical
 *  whole-file rewrite — lands in a new message, so it re-pends review).
 *  Pure. */
export function changeFp(d: ChangeEntry): string {
  return `${d.kind}|${d.additions}|${d.deletions}|${(d.patch ?? '').length}|${d.status}|${d.msg ?? ''}`;
}

function revKey(sessionID: string, rel: string): string {
  return `${sessionID}|${rel}`;
}

export function isReviewed(sessionID: string, d: ChangeEntry): boolean {
  return reviewedFp.get(revKey(sessionID, d.rel)) === changeFp(d);
}

export function markReviewed(sessionID: string, d: ChangeEntry) {
  reviewedFp.set(revKey(sessionID, d.rel), changeFp(d));
  scheduleReviewedPersist();
}

// Review persistence (a reload must not resurrect Kept/Rejected files):
// reviewed fingerprints + rejected hunk sets, debounced to localStorage,
// hydrated once in initChat. beforeCache (whole-file contents) and the
// expansion UI stay session-local — before reconstructs on demand.
const REVIEW_LS_KEY = 'barang.review.v1';
const REVIEW_MAX_KEYS = 300;
const REJECT_MAX_KEYS = 100;

function persistReviewedState() {
  try {
    const reviewed: Record<string, string> = {};
    for (const [k, v] of reviewedFp) reviewed[k] = v;
    const rejected: Record<string, number[]> = {};
    for (const [k, v] of rejectedHunks) rejected[k] = [...v];
    // Cap (drop oldest — insertion order).
    const rks = Object.keys(reviewed);
    for (const k of rks.slice(0, Math.max(0, rks.length - REVIEW_MAX_KEYS))) delete reviewed[k];
    const jks = Object.keys(rejected);
    for (const k of jks.slice(0, Math.max(0, jks.length - REJECT_MAX_KEYS))) delete rejected[k];
    localStorage.setItem(REVIEW_LS_KEY, JSON.stringify({ v: 1, reviewed, rejected }));
  } catch { /* storage full/blocked — best effort */ }
}

let reviewedTimer: ReturnType<typeof setTimeout> | null = null;

/** Schedule a persist after review mutations. Exported for smoke. */
export function scheduleReviewedPersist() {
  if (reviewedTimer) return;
  reviewedTimer = setTimeout(() => {
    reviewedTimer = null;
    persistReviewedState();
  }, 1000);
}

/** Load persisted review state (initChat hydration). Exported for smoke. */
export function loadReviewedState(): { reviewed: number; rejected: number } {
  const out = { reviewed: 0, rejected: 0 };
  try {
    const raw = localStorage.getItem(REVIEW_LS_KEY);
    if (!raw) return out;
    const data = JSON.parse(raw) as { reviewed?: Record<string, string>; rejected?: Record<string, number[]> };
    // The caps limit what re-enters memory, never what counts as stored —
    // a saturated profile must still report its persisted entries (smoke
    // calls this after init already filled the maps).
    for (const [k, v] of Object.entries(data.reviewed ?? {})) {
      if (typeof v !== 'string') continue;
      out.reviewed++;
      if (reviewedFp.size < REVIEW_MAX_KEYS) reviewedFp.set(k, v);
    }
    for (const [k, v] of Object.entries(data.rejected ?? {})) {
      if (!Array.isArray(v)) continue;
      out.rejected++;
      if (rejectedHunks.size < REJECT_MAX_KEYS) {
        rejectedHunks.set(k, new Set(v.filter((n) => Number.isInteger(n) && (n as number) >= 0).slice(0, 50)));
      }
    }
  } catch { /* corrupt — start fresh */ }
  return out;
}

/** Current content of a change (detached-aware). Null when unreadable. */
async function readChangeCurrent(d: ChangeEntry): Promise<string | null> {
  try {
    const f = isAbsolutePath(d.rel) ? await fsApi.readAbsolute(d.rel) : await fsApi.read(d.rel);
    if (f.binary) return null;
    return f.content ?? '';
  } catch {
    return null;
  }
}

/** Pristine pre-edit content for an edit-kind change (cached per fp).
 *  Null when the file drifted since the agent edit. */
async function beforeForChange(sid: string, d: ChangeEntry, current: string): Promise<string | null> {
  if (d.kind !== 'edit' || !d.patch) return null;
  const key = `${revKey(sid, d.rel)}|${changeFp(d)}`;
  const hit = beforeCache.get(key);
  if (hit !== undefined) return hit;
  const before = roundTripChange(current, d.patch);
  if (before === null || before.length > 1024 * 1024) return null;
  beforeCache.set(key, before);
  if (beforeCache.size > 30) beforeCache.delete(beforeCache.keys().next().value!);
  return before;
}

/** True when the file holds exactly the expected review state (pristine
 *  base plus already-rejected hunks — anything else means someone touched
 *  it since, and rejects stay out). */
function isExpectedReviewState(before: string, patch: string, rejected: Set<number>, current: string): boolean {
  const norm = (t: string) => t.split(/\r?\n/).join('\n');
  const out = applyHunkSubset(before, patch, rejected);
  return out !== null && out === norm(current);
}

export interface RejectOpts {
  quiet?: boolean; // Reject-all: caller toasts the summary, not per file
  preconfirmed?: boolean; // master confirm already covers destructive ops
}

const toastRejectFail = (hooks: ChatHooks, rel: string, why: string, quiet?: boolean) => {
  if (!quiet) hooks.toast(`${rel}: ${why}`, 'error');
};

/** Reject one file (restore pre-edit). Returns true when resolved. */
async function rejectChangeFile(sid: string, d: ChangeEntry, hooks: ChatHooks, opts?: RejectOpts): Promise<boolean> {
  const current = await readChangeCurrent(d);
  if (current === null) {
    if (!opts?.quiet) hooks.toast(`Cannot read ${d.rel} — review it in the diff instead.`, 'error');
    return false;
  }
  if (d.kind === 'edit' && d.patch) {
    const before = await beforeForChange(sid, d, current);
    const key = `${revKey(sid, d.rel)}|${changeFp(d)}`;
    const already = rejectedHunks.get(key) ?? new Set<number>();
    if (before === null || !isExpectedReviewState(before, d.patch, already, current)) {
      if (!opts?.quiet) hooks.toast(`${d.rel} changed since this edit — open the diff to reconcile manually.`, 'error');
      return false;
    }
    const r = await writeTabContent(d.rel, before);
    if (r === 'dirty') { toastRejectFail(hooks, d.rel, 'has your unsaved edits — save or close them first', opts?.quiet); return false; }
    if (r !== 'ok') { toastRejectFail(hooks, d.rel, 'reject failed', opts?.quiet); return false; }
    rejectedHunks.delete(`${revKey(sid, d.rel)}|${changeFp(d)}`);
    markReviewed(sid, d);
    return true;
  }
  return rejectWriteChange(sid, d, hooks, opts);
}

/** Reject a whole-file write (no session snapshot of "before" — git HEAD
 *  or delete, always confirmed unless the master confirm covers it). */
async function rejectWriteChange(sid: string, d: ChangeEntry, hooks: ChatHooks, opts?: RejectOpts): Promise<boolean> {
  const name = d.rel.split('/').pop() ?? d.rel;
  if (isAbsolutePath(d.rel)) {
    if (!opts?.preconfirmed) {
      const ok = await confirmDialog({
        title: `Delete ${name}?`,
        message: 'No pre-edit snapshot exists for this file. Delete it?',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return false;
    }
    const r = await removeTabFile(d.rel);
    if (r === 'dirty') { toastRejectFail(hooks, d.rel, 'has your unsaved edits — save or close them first', opts?.quiet); return false; }
    if (r !== 'ok') { toastRejectFail(hooks, d.rel, 'delete failed', opts?.quiet); return false; }
    markReviewed(sid, d);
    return true;
  }
  let info: { isRepo?: boolean; files?: Array<{ path: string; work: string }> } | null = null;
  try {
    info = await barang().git('info');
  } catch { info = null; }
  if (!info?.isRepo) {
    if (!opts?.quiet) hooks.toast('No snapshot to reject to (not a git repo) — delete or edit the file manually.', 'error');
    return false;
  }
  const hit = (info.files ?? []).find((f) => f.path === d.rel);
  let headBefore = '';
  try {
    const gd = await barang().git('diff', { path: d.rel });
    headBefore = typeof gd?.before === 'string' ? gd.before : '';
  } catch { headBefore = ''; }
  const current = await readChangeCurrent(d);
  if (current !== null && headBefore !== '' && current === headBefore) {
    markReviewed(sid, d); // no effective change — just done
    return true;
  }
  if (hit?.work === '?' || (headBefore === '' && !hit)) {
    if (!opts?.preconfirmed) {
      const ok = await confirmDialog({
        title: `Delete ${name}?`,
        message: `${d.rel} was created during this session. Delete it?`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return false;
    }
    const r = await removeTabFile(d.rel);
    if (r === 'dirty') { toastRejectFail(hooks, d.rel, 'has your unsaved edits — save or close them first', opts?.quiet); return false; }
    if (r !== 'ok') { toastRejectFail(hooks, d.rel, 'delete failed', opts?.quiet); return false; }
    markReviewed(sid, d);
    return true;
  }
  if (!opts?.preconfirmed) {
    const ok = await confirmDialog({
      title: `Restore ${name} to HEAD?`,
      message: `${d.rel} has no session snapshot — restoring the committed version discards uncommitted changes.`,
      confirmLabel: 'Restore',
      danger: true,
    });
    if (!ok) return false;
  }
  const r = await writeTabContent(d.rel, headBefore);
  if (r === 'dirty') { toastRejectFail(hooks, d.rel, 'has your unsaved edits — save or close them first', opts?.quiet); return false; }
  if (r !== 'ok') { toastRejectFail(hooks, d.rel, 'restore failed', opts?.quiet); return false; }
  markReviewed(sid, d);
  return true;
}

/** Reject a single hunk (order-independent: recomputed from the pristine
 *  base every time, so multi-hunk rejects never drift). */
async function rejectChangeHunk(sid: string, d: ChangeEntry, idx: number, hooks: ChatHooks): Promise<void> {
  if (d.kind !== 'edit' || !d.patch) return;
  const current = await readChangeCurrent(d);
  if (current === null) {
    hooks.toast(`Cannot read ${d.rel} — review it in the diff instead.`, 'error');
    return;
  }
  const before = await beforeForChange(sid, d, current);
  const key = `${revKey(sid, d.rel)}|${changeFp(d)}`;
  const rej = new Set(rejectedHunks.get(key) ?? []);
  if (before === null || !isExpectedReviewState(before, d.patch, rej, current)) {
    hooks.toast(`${d.rel} changed since this edit — open the diff to reconcile manually.`, 'error');
    return;
  }
  rej.add(idx);
  const out = applyHunkSubset(before, d.patch, rej);
  if (out === null) {
    hooks.toast('That hunk would not apply cleanly — reject the whole file instead.', 'error');
    return;
  }
  const r = await writeTabContent(d.rel, out);
  if (r === 'dirty') {
    hooks.toast(`${d.rel} has your unsaved edits — save or close them first.`, 'error');
    return;
  }
  if (r !== 'ok') {
    hooks.toast(`Reject failed for ${d.rel}.`, 'error');
    return;
  }
  rejectedHunks.set(key, rej);
  scheduleReviewedPersist();
  hooks.toast(`Hunk rejected in ${d.rel}.`, 'info');
}

/** Reject every pending file behind one master confirm. */
async function rejectAllChanges(sid: string, pending: ChangeEntry[], hooks: ChatHooks): Promise<void> {
  if (!pending.length) return;
  const ok = await confirmDialog({
    title: `Reject all ${pending.length} change(s)?`,
    message: 'Every file is restored to its pre-edit state. Agent-created files are deleted. This cannot be undone.',
    confirmLabel: 'Reject all',
    danger: true,
  });
  if (!ok) return;
  let done = 0;
  let failed = 0;
  for (const d of pending) {
    try {
      if (await rejectChangeFile(sid, d, hooks, { quiet: true, preconfirmed: true })) done++;
      else failed++;
    } catch {
      failed++;
    }
  }
  hooks.toast(
    failed ? `Rejected ${done} file(s), ${failed} need attention.` : `Rejected ${done} file(s).`,
    failed ? 'error' : 'info',
  );
}

const CHAT_WINDOW = 150; // rendered messages (older hidden behind a button)
const CHANGES_CAP = 200; // rendered change rows (counts stay exact)
let chatShown = CHAT_WINDOW;
let lastChatSession: string | null | undefined = undefined;
let chatKeepScroll = false; // "show more" preserves position instead of jumping
let requestChatPaint: (() => void) | null = null;
let dcSig = '';
let dcOut: ChangeEntry[] = [];
// Transcript chrome: a full rebuild happens on every stream frame, so the
// enter animations are keyed to turns/rows the previous paint already showed.
let msgSeenKeys = new Set<string>();
let memoryBadgeSeen = new Set<string>();
// First boot paints the whole agent panel as a skeleton (session strip,
// transcript, composer) until the initial session load settles.
let sessionsBooted = false;
let seenSteps = new Set<string>();
let suppressAnim = false; // true for the first paint of a session switch
// "N Files Changed" cards the reader collapsed (survives stream repaints).
let collapsedFileCards = new Set<string>();
// Qoder-style pinned question: once the prompt that owns the answer on screen
// has scrolled out of view, a compact summary bar floats at the top of the
// transcript. Rows never stick — the answer keeps the whole scrollport — and
// clicking the bar jumps back to the question itself.
let pinBar: HTMLButtonElement | null = null;
let pinBarText: HTMLElement | null = null;
let pinnedQuestionId: string | null = null;
// Question flashed after a jump. Survives the stream repaints that recreate
// the row, so the highlight is not wiped mid-animation.
let jumpTargetId = '';
let jumpTargetUntil = 0;
const JUMP_FLASH_MS = 1500;

/** Pin exactly one question summary: the last user prompt whose top has
 *  scrolled above the scrollport. Live offsetTop reads are safe here because
 *  no row is ever sticky, so pinning never changes the layout it measures. */
function syncChatPin(list: HTMLElement) {
  const bar = pinBar;
  if (!bar) return;
  const rows = Array.from(list.querySelectorAll<HTMLElement>('.msg.is-user'));
  const active = rows.length ? pickPinnedQuestion(rows.map((r) => ({ top: r.offsetTop })), list.scrollTop) : -1;
  // Nothing to pin on a short transcript: the prompt is always on screen.
  const on = active >= 0 && list.scrollHeight - list.clientHeight > 48;
  if (on) {
    const row = rows[active];
    const qid = row.dataset.qid ?? '';
    if (qid !== pinnedQuestionId && pinBarText) {
      pinnedQuestionId = qid;
      pinBarText.textContent = row.dataset.qtext ?? '';
    }
  }
  bar.classList.toggle('is-on', on);
  bar.tabIndex = on ? 0 : -1;
}

/** Scroll back to the question the summary stands for, then flash it so the
 *  reader sees where they landed (Qoder's jump-to-question). */
function jumpToQuestion(list: HTMLElement, id: string) {
  const row = Array.from(list.querySelectorAll<HTMLElement>('.msg.is-user'))
    .find((r) => r.dataset.qid === id);
  if (!row) return;
  jumpTargetId = id;
  jumpTargetUntil = Date.now() + JUMP_FLASH_MS;
  row.classList.add('is-jump-target');
  // Land the question card just under the top edge: it is fully readable
  // there and the summary bar hides itself (the card is the summary now).
  list.scrollTo({ top: Math.max(0, row.offsetTop - 8), behavior: 'smooth' });
  window.setTimeout(() => {
    if (jumpTargetId !== id) return;
    jumpTargetId = '';
    row.classList.remove('is-jump-target');
    list.querySelector('.msg.is-jump-target')?.classList.remove('is-jump-target');
  }, JUMP_FLASH_MS);
}

/** Loading skeleton that mirrors the transcript's rhythm: agent block,
 *  user bubble, agent block — avatar + bars instead of a blank card. */
function appendMessageSkeletons(list: HTMLElement) {
  const rows: Array<{ user: boolean; widths: string[] }> = [
    { user: false, widths: ['78%', '64%', '41%'] },
    { user: true, widths: ['58%', '34%'] },
    { user: false, widths: ['86%', '70%', '52%', '28%'] },
  ];
  for (const r of rows) {
    const row = el('div', { class: `msg-skel${r.user ? ' is-user' : ''}` });
    if (!r.user) row.append(el('span', { class: 'skel-avatar' }));
    const lines = el('div', { class: 'skel-lines' });
    for (const w of r.widths) lines.append(el('span', { class: 'skel-line', style: `width:${w}` }));
    row.append(lines);
    list.append(row);
  }
}

function renderMessages(list: HTMLElement, hooks: ChatHooks) {
  const { messages, activeId, busy, status, statusInfo, error, memoryUpdatedIds, errorLog } = agentStore.get();
  const showReasoning = readSettings().showReasoning;
  const showActivity = readSettings().showActivity;
  // Scroll anchor: capture BEFORE clearing (innerHTML resets scrollTop).
  const prevTop = list.scrollTop;
  const prevHeight = list.scrollHeight;
  const atBottom = prevHeight - prevTop - list.clientHeight < 48;
  // Open expanders survive the rebuild (Qoder keeps your unfolded step open).
  const openKeys = collectOpenKeys(list);
  list.innerHTML = '';
  const sessionSwitched = activeId !== lastChatSession;
  if (sessionSwitched) {
    lastChatSession = activeId;
    chatShown = CHAT_WINDOW; // fresh session starts at the tail
  }
  if (!messages.length && (busy || status === 'connecting' || !sessionsBooted)) {
    // Loading skeleton (boot / connecting / first response streaming in).
    appendMessageSkeletons(list);
    return;
  }
  if (!messages.length) {
    const empty = el('div', { class: 'chat-empty' });
    empty.append(
      el('div', { class: 'chat-empty-title' }, 'Ask the agent anything'),
      'It can read, edit, and run your project. Type @ to attach a file. Enter sends, Shift+Enter adds a line.',
    );
    list.append(empty);
  }
  // Window the history: giant sessions render only the tail (older messages
  // behind a button). Full rebuilds each stream frame stay O(window).
  const { visible, hidden } = sliceWindow(messages, chatShown);
  if (hidden > 0) {
    const more = el('button', { class: 'msg-more-btn' }, `Show ${Math.min(hidden, CHAT_WINDOW)} earlier messages (${hidden} hidden)`) as HTMLButtonElement;
    more.onclick = () => {
      chatShown += CHAT_WINDOW;
      chatKeepScroll = true;
      requestChatPaint?.();
    };
    list.append(more);
  }
  const shownRunErrors = new Set<string>();
  // Store-level failures are logged per session and anchored to the message
  // they followed (timeline order survives later sends).
  const appendErrorRow = (text: string) => {
    shownRunErrors.add(text);
    const eb = el('div', { class: 'msg is-agent' });
    const errBody = el('div', { class: 'msg-body' });
    const row = el('div', { class: 'msg-runerr' });
    row.append(iconEl('alert', 13), el('span', {}, text));
    errBody.append(row);
    if (isFreeTierGateError(text)) {
      const g = el('div', { class: 'msg-runerr is-guide' });
      g.append(iconEl('info', 13), el('span', {}, freeTierGuidance()));
      errBody.append(g);
    }
    if (isModelAccessError(text)) {
      const g = el('div', { class: 'msg-runerr is-guide' });
      g.append(iconEl('info', 13), el('span', {}, modelAccessGuidance()));
      errBody.append(g);
    }
    eb.append(errBody);
    list.append(eb);
  };
  const errorById = new Map<string, string[]>();
  const orphanErrors: string[] = [];
  for (const e of activeId ? errorLog[activeId] ?? [] : []) {
    if (e.afterId && visible.some((m) => String(m?.info?.id ?? '') === e.afterId)) {
      const arr = errorById.get(e.afterId) ?? [];
      arr.push(e.text);
      errorById.set(e.afterId, arr);
    } else {
      orphanErrors.push(e.text); // anchor scrolled out of the window
    }
  }
  // Relay echo guard: while a relay run owns this session, the server holds
  // transitional partial echoes (file staged, tool chatter, then the prompt)
  // that look like duplicated chats/images mid-run. Hide those; the
  // optimistic bubble carries the message until completion replaces all.
  const echoGuard = relayEchoGuard();
  // First paint of a session: everything is "already seen" — no replay of
  // enter animations for history the user did not just create.
  if (sessionSwitched) {
    suppressAnim = true;
    seenSteps.clear();
    msgSeenKeys = new Set();
    memoryBadgeSeen = new Set();
    collapsedFileCards = new Set();
    jumpTargetId = '';
  }
  const nextSeen = new Set<string>();
  const nextBadgeSeen = new Set<string>();
  const renderedIds = new Set<string>(); // messages that got a transcript row
  const firstPaintOfSession = suppressAnim;
  let shown = 0;
  // One rendered row per message (filters applied) so the file-change card can
  // be planned per assistant run, Qoder style.
  const rows = visible
    .filter((m) => !isTransientRelayEcho(m, echoGuard, activeId))
    .map((m) => ({
      m,
      role: String(m.info?.role ?? 'assistant').toLowerCase(),
      parts: (m.parts ?? []).filter(
        (p) => !isStepMarker(p as ChatPart) &&
          (showReasoning || !isReasoningPart(p as { type?: unknown })) &&
          (showActivity || !isActivityPart(p as { type?: unknown })),
      ),
    }))
    .filter((r) => r.parts.length > 0 || (r.role !== 'user' && !!messageErrorText(r.m.info?.error))); // keep error-only runs visible
  const filePlans = planTurnFiles(rows);
  const actionPlans = planTurnActions(rows);
  const renderedFileCards = new Set<ChatPart[]>(); // one card per run
  const renderedWorked = new Set<ChatPart[][]>(); // one summary per run
  // Consecutive assistant messages are one visual turn (Qoder): paragraphs
  // flow together, no repeated headers.
  let prevRole: string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const { m, role, parts } = rows[i];
    const isUser = role === 'user';
    const merged = !isUser && prevRole === role;
    // One action strip per turn: it belongs to the last message of the run,
    // not to every step (Qoder shows it once, under the answer).
    const lastOfRun = !rows[i + 1] || rows[i + 1].role !== role;
    prevRole = role;
    const wrap = el('div', { class: `msg ${isUser ? 'is-user' : 'is-agent'}${merged ? ' is-cont' : ''}` });
    // Body: prose on the surface, activity folded into rows, edits as file
    // cards, media inline (Qoder's turn layout — no per-turn header).
    const body = el('div', { class: `msg-body${isUser ? ' is-bubble' : ''}` });
    // Qoder-style pinned question: every user row carries the id + a one-line
    // plain-text prompt, which the pinned summary bar renders when the row
    // scrolls out of view. A row that a jump just landed on stays flashed.
    if (isUser) {
      const qid = String(m.info?.id ?? '');
      const plain = messagePlainText(parts as ChatPart[]).replace(/\s+/g, ' ').trim();
      wrap.dataset.qid = qid;
      // Attachment-only prompts carry no prose — the bar still needs a label.
      wrap.dataset.qtext = truncateText(plain || 'Your question', 400).text;
      if (qid && qid === jumpTargetId && Date.now() < jumpTargetUntil) wrap.classList.add('is-jump-target');
    }
    for (const g of groupParts(parts as ChatPart[])) {
      if (g.kind === 'steps') {
        // Long turns fold every step into one "Worked on N actions" line.
        const ap = actionPlans[i];
        if (ap && ap.total >= WORKED_ON_MIN) {
          if (ap.isFirstStepMsg && !renderedWorked.has(ap.groups)) {
            renderedWorked.add(ap.groups);
            body.append(workedBlock(ap, openKeys));
          }
          continue;
        }
        body.append(stepsBlock(g.parts, openKeys));
      } else if (g.kind === 'fileops') {
        // A long turn's edits collapse into ONE "N Files Changed" card that
        // renders where the run's last edit group sits.
        const plan = filePlans[i];
        if (plan && fileOpsFor(plan.parts).length >= FILE_BATCH_MIN) {
          if (plan.isLastFileopMsg && !renderedFileCards.has(plan.parts)) {
            renderedFileCards.add(plan.parts);
            body.append(fileOpsBlock(plan.parts, collapsedFileCards));
          }
        } else {
          body.append(fileOpsBlock(g.parts, collapsedFileCards));
        }
      } else for (const p of g.parts) renderPart(p as Record<string, unknown>, body, openKeys);
    }
    // Only attach a body that actually rendered something. A long turn folds
    // every step into the "Worked on" line and every edit into the file card,
    // so most step rows produce an empty body — attaching it would leave an
    // empty .msg wrapper (and its chat-list gap) for each one.
    if (body.childNodes.length) wrap.append(body);
    // Server-reported run failures live on the assistant message — show them
    // inline in the transcript, not just as a toast.
    if (role !== 'user') {
      const runErr = messageErrorText(m.info?.error);
      if (runErr) {
        shownRunErrors.add(runErr);
        const eb = el('div', { class: 'msg-runerr' });
        eb.append(iconEl('alert', 13), el('span', {}, runErr));
        wrap.append(eb);
        // Free-tier gate: the raw 403 sends users down the wrong path
        // (account/auth/client version). Append what actually helps.
        if (isFreeTierGateError(runErr)) {
          const g = el('div', { class: 'msg-runerr is-guide' });
          g.append(iconEl('info', 13), el('span', {}, freeTierGuidance()));
          wrap.append(g);
        }
        // Retired/unentitled model ID: likewise actionable, different fix.
        if (isModelAccessError(runErr)) {
          const g = el('div', { class: 'msg-runerr is-guide' });
          g.append(iconEl('info', 13), el('span', {}, modelAccessGuidance()));
          wrap.append(g);
        }
      }
    }
    // Qoder's under-turn action strip: icon-only, copy for every turn,
    // thumbs for answers, revert on prompts — once per turn, never per step.
    if (isUser || lastOfRun) {
      const actions = el('div', { class: 'msg-actions' });
      const iconAction = (name: IconName, title: string, run: (btn: HTMLButtonElement) => void) => {
        const b = el('button', { class: 'msg-action', title, type: 'button' }) as HTMLButtonElement;
        b.append(iconEl(name, 14));
        b.onclick = () => run(b);
        return b;
      };
      const copySource = messagePlainText(parts as ChatPart[]);
      actions.append(iconAction('copy', 'Copy message', (b) => {
        void copyText(copySource).then((ok) => {
          b.classList.toggle('is-done', ok);
          setTimeout(() => b.classList.remove('is-done'), 1200);
          hooks.toast(ok ? 'Message copied.' : 'Copy failed.', ok ? 'info' : 'error');
        });
      }));
      if (!isUser) {
        // Local feedback marks (no backend in this build): press to toggle.
        const up = iconAction('thumbUp', 'Good response', (b) => {
          const on = !b.classList.contains('is-on');
          b.classList.toggle('is-on', on);
          down.classList.remove('is-on');
        });
        const down = iconAction('thumbDown', 'Bad response', (b) => {
          const on = !b.classList.contains('is-on');
          b.classList.toggle('is-on', on);
          up.classList.remove('is-on');
        });
        actions.append(up, down);
      }
      if (isUser && m.info?.id && activeId) {
        const btn = el('button', { class: 'msg-action msg-revert', title: 'Revert this message and restore files to before it' }) as HTMLButtonElement;
        const msgId = String(m.info.id);
        const sessId = activeId;
        btn.append(iconEl('history', 14));
        if (agentStore.get().busy) btn.toggleAttribute('disabled', true);
        btn.onclick = () => {
          void (async () => {
            const ok = await confirmDialog({
              title: 'Revert this message?',
              message: 'The message and everything after it will be hidden, and files restored to before it. You can undo with Unrevert (clock button above).',
              confirmLabel: 'Revert',
            });
            if (!ok) return;
            btn.toggleAttribute('disabled', true);
            try {
              await revertMessage(sessId, msgId);
              hooks.toast('Message reverted — files restored. “Unrevert” (clock button above) undoes this.', 'info');
            } catch (e) {
              hooks.toast(`Revert failed: ${(e as Error).message}`, 'error');
            } finally {
              btn.toggleAttribute('disabled', false);
            }
          })();
        };
        actions.append(btn);
      }
      wrap.append(actions);
    }
    // Memory Updated badge (Qoder-style): belongs to the assistant message of
    // the turn that wrote memory — it stays with that turn across later sends.
    const badgeIds = activeId ? memoryUpdatedIds[activeId] ?? [] : [];
    if (!isUser && m.info?.id && badgeIds.includes(String(m.info.id))) {
      const badge = el('div', { class: 'memory-badge' });
      badge.append(iconEl('bulb', 13), el('span', {}, 'Memory Updated'));
      // Keyed like the rows: the transcript is rebuilt on every stream frame,
      // so an unconditional animation would replay the badge constantly.
      const badgeKey = String(m.info.id);
      if (!firstPaintOfSession && !memoryBadgeSeen.has(badgeKey)) badge.classList.add('is-new');
      nextBadgeSeen.add(badgeKey);
      wrap.append(badge);
    }
    // Enter animation: only the tail turns the previous paint did not show.
    const msgKey = String(m.info?.id ?? '') || `i${shown}`;
    if (!firstPaintOfSession && !msgSeenKeys.has(msgKey) && shouldAnimate(shown, rows.length)) {
      wrap.classList.add('msg-enter');
    }
    nextSeen.add(msgKey);
    // Skip fully empty rows (all parts folded away, no actions/errors/badge):
    // appending them would stack empty .msg gaps between the summary and the
    // file-changes card.
    if (wrap.childNodes.length) list.append(wrap);
    const msgId = String(m.info?.id ?? '');
    renderedIds.add(msgId);
    for (const t of errorById.get(msgId) ?? []) {
      if (!shownRunErrors.has(t)) appendErrorRow(t);
    }
    shown++;
  }
  msgSeenKeys = nextSeen;
  memoryBadgeSeen = nextBadgeSeen;
  suppressAnim = false;
  // Streaming caret: a soft block right after the newest answer text (Qoder).
  if (busy) {
    const agents = list.querySelectorAll('.msg.is-agent .msg-body');
    const lastBody = agents[agents.length - 1];
    const mds = lastBody?.querySelectorAll('.msg-md');
    const tail = mds?.[mds.length - 1];
    if (tail) tail.append(el('span', { class: 'stream-caret' }));
  }
  // Transport/submit failures (store error) also land in the transcript —
  // a toast alone is gone before the user reads it. Skipped when the same
  // text already renders on a run-error row above.
  for (const [id, texts] of errorById) {
    if (renderedIds.has(id)) continue; // anchor had no row — fall back to the tail
    for (const text of texts) if (!shownRunErrors.has(text)) appendErrorRow(text);
  }
  for (const text of orphanErrors) {
    if (!shownRunErrors.has(text)) appendErrorRow(text);
  }
  if (error && !shownRunErrors.has(error)) appendErrorRow(error);
  // Never yank a reader who scrolled up mid-stream (Cursor-like): only follow
  // the tail when they were already there, or on the first paint of a session.
  const mode = nextScrollMode({ atBottom, sessionSwitched, keepScroll: chatKeepScroll });
  switch (mode) {
    case 'keep':
      // "Show more" prepended above: hold the reading position steady.
      list.scrollTop = list.scrollHeight - prevHeight + prevTop;
      chatKeepScroll = false;
      break;
    case 'bottom':
      list.scrollTop = list.scrollHeight;
      break;
    case 'restore':
      // The rebuild reset scrollTop; put the reader back where they were.
      list.scrollTop = prevTop;
      break;
  }
}

export function initChat(panel: HTMLElement, hooks: ChatHooks) {
  panel.classList.add('agent-panel');
  // Review state survives reloads (a reopened project must not re-ask
  // already Kept/Rejected files).
  loadReviewedState();
  window.addEventListener('beforeunload', persistReviewedState);

  const sessSection = el('div', { class: 'agent-section sess-section' });
  const sessRow = el('div', { class: 'sess-row' });
  const sessList = el('div', { class: 'sess-list' }); // Cursor-style session pills
  const btnNew = el('button', { class: 'icon-btn', title: 'New session' }) as HTMLButtonElement;
  btnNew.append(iconEl('plus', 15));
  const btnDel = el('button', { class: 'icon-btn', title: 'Delete session' }) as HTMLButtonElement;
  btnDel.append(iconEl('trash', 15));
  const btnUnrevert = el('button', { class: 'icon-btn', title: 'Restore messages hidden by revert' }) as HTMLButtonElement;
  btnUnrevert.append(iconEl('history', 15));
  sessRow.append(sessList, btnNew, btnUnrevert, btnDel);
  sessSection.append(sessRow);
  // The strip scrolls horizontally (hidden scrollbar) so past sessions stay
  // reachable; translate a plain vertical wheel into horizontal travel.
  sessList.addEventListener('wheel', (e: WheelEvent) => {
    const max = sessList.scrollWidth - sessList.clientWidth;
    if (max <= 0) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (delta === 0) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sessList.clientWidth : 1;
    sessList.scrollLeft += delta * unit;
  }, { passive: false });

  const perms = el('div', { class: 'perms' });
  const quests = el('div', { class: 'quests' });
  const list = el('div', { class: 'chat-list' });
  // Qoder-style transcript frame: the list scrolls, a floating pill jumps back
  // to the latest turn when the reader wandered up (it fades in/out).
  const chatScroll = el('div', { class: 'chat-scroll' });
  const btnBottom = el('button', { class: 'scroll-bottom is-off', title: 'Scroll to latest' }) as HTMLButtonElement;
  btnBottom.append(iconEl('arrowDown', 16));
  btnBottom.onclick = () => list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
  // The pinned question summary: a compact bar over the top of the transcript
  // that jumps back to the prompt once that prompt has scrolled out of view.
  const pinBarEl = el('button', {
    class: 'chat-pinbar', type: 'button', title: 'Jump to the question',
    'aria-label': 'Jump to the question', tabindex: '-1',
  }) as HTMLButtonElement;
  const pinGlyph = iconEl('user', 12);
  pinGlyph.classList.add('pinbar-glyph');
  const pinText = el('span', { class: 'pinbar-text' });
  const pinJump = iconEl('arrowDown', 13);
  pinJump.classList.add('pinbar-jump');
  pinBarEl.append(pinGlyph, pinText, pinJump);
  pinBarEl.onclick = () => {
    if (pinnedQuestionId) jumpToQuestion(list, pinnedQuestionId);
  };
  pinBar = pinBarEl;
  pinBarText = pinText;
  chatScroll.append(list, pinBarEl, btnBottom);
  const syncScrollBtn = () => {
    const gap = list.scrollHeight - list.scrollTop - list.clientHeight;
    btnBottom.classList.toggle('is-off', gap < 80);
  };
  let scrollRaf = 0;
  list.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      syncScrollBtn();
      syncChatPin(list);
    });
  }, { passive: true });
  const errBox = el('div', { class: 'chat-err hidden' });
  const busyRow = el('div', { class: 'busy-row hidden' });
  const busyTxt = el('span', {}, 'Agent working…');
  const btnAbort = el('button', { class: 'btn btn-danger btn-sm' }, 'Stop') as HTMLButtonElement;
  btnAbort.prepend(iconEl('stop', 11));
  btnAbort.onclick = () => void abortActive();
  // Stuck-tool recovery: stop the wedged run and auto-continue from its
  // last state — no retyping. Only offered while stuck is flagged.
  const btnContinue = el('button', { class: 'btn btn-sm hidden', title: 'Stop this run and continue from its last completed state' }, 'Stop & continue') as HTMLButtonElement;
  btnContinue.onclick = () => {
    void (async () => {
      const stuck = agentStore.get().relayStuck;
      const quietMs = stuck ? Date.now() - stuck.since : 0;
      btnContinue.toggleAttribute('disabled', true);
      try {
        await abortActive();
        const ok = await sendMessage(stuckContinueText(stuck?.tool ?? null, quietMs));
        if (!ok && !agentStore.get().error) hooks.toast('Could not continue — try sending manually.', 'error');
      } finally {
        btnContinue.toggleAttribute('disabled', false);
      }
    })();
  };
  busyRow.append(el('span', { class: 'spinner' }), busyTxt, btnAbort, btnContinue);

  // Agent todo checklist (server-owned; read-only — the agent manages it).
  const todosSec = el('div', { class: 'todos-sec hidden' });
  const todosToggle = el('button', { class: 'todos-toggle', title: 'Collapse/expand agent todos' }) as HTMLButtonElement;
  const todosTw = el('span', { class: 'tw' });
  todosTw.append(iconEl('chevR', 12));
  const todosTitle = el('span', { class: 'todos-title' }, 'Todos');
  todosToggle.append(todosTw, todosTitle);
  const todosList = el('div', { class: 'todos-list' });
  todosSec.append(todosToggle, todosList);
  todosToggle.onclick = () => {
    const id = agentStore.get().activeId ?? '';
    todosTouched.add(id); // explicit user choice beats the auto rules below
    if (todosCollapsed.has(id)) todosCollapsed.delete(id);
    else todosCollapsed.add(id);
    paintTodos();
  };

  const changesSec = el('div', { class: 'changes-sec hidden' });
  const changesHead = el('div', { class: 'changes-head' });
  const changesToggle = el('button', { class: 'changes-toggle', title: 'Collapse/expand changed files' }) as HTMLButtonElement;
  const changesTw = el('span', { class: 'tw' });
  changesTw.append(iconEl('chevR', 12));
  const changesTitle = el('span', { class: 'changes-title' }, 'Changes');
  const changesCount = el('span', { class: 'changes-count' });
  changesToggle.append(changesTw, changesTitle, changesCount);
  const changesRefresh = el('button', { class: 'icon-btn', title: 'Refresh changed files' }) as HTMLButtonElement;
  changesRefresh.append(iconEl('refresh', 13));
  changesRefresh.onclick = () => void refreshActive().catch((e) => hooks.toast(e.message, 'error'));
  const btnKeepAll = el('button', { class: 'btn btn-sm', title: 'Accept all changes in this session' }, 'Keep all') as HTMLButtonElement;
  const btnRejectAll = el('button', { class: 'btn btn-sm', title: 'Restore every file to its pre-edit state' }, 'Reject all') as HTMLButtonElement;
  changesHead.append(changesToggle, changesRefresh, btnKeepAll, btnRejectAll);
  const changesList = el('div', { class: 'changes-list' });
  changesSec.append(changesHead, changesList);
  changesToggle.onclick = () => {
    const id = agentStore.get().activeId ?? '';
    changesTouched.add(id); // explicit user choice beats the auto rules below
    if (changesCollapsed.has(id)) changesCollapsed.delete(id);
    else changesCollapsed.add(id);
    paintChanges();
  };

  const composer = el('div', { class: 'composer' });
  const attachBar = el('div', { class: 'attach-bar hidden' });
  const queueSec = el('div', { class: 'queue-sec hidden' });
  const box = el('div', { class: 'composer-box' });
  const input = el('textarea', {
    class: 'composer-input',
    placeholder: 'Ask, build, refactor…',
    title: '@ to attach a file · paste/drop images · Enter sends, Shift+Enter adds a line',
  }) as HTMLTextAreaElement;
  input.rows = 2;
  const suggest = el('div', { class: 'suggest hidden' });
  const sendRow = el('div', { class: 'send-row' });
  const agentBtn = el('button', { class: 'agent-btn', title: 'Agent' }) as HTMLButtonElement;
  const modelBtn = el('button', { class: 'model-btn', title: 'Model' }) as HTMLButtonElement;
  const btnSend = el('button', { class: 'btn btn-primary btn-icon', title: 'Send (Enter)' }) as HTMLButtonElement;
  btnSend.append(iconEl('send', 14));
  // CLI Relay route badge: visible when this composer send would go through
  // the official CLI instead of serve (opencode models + relay setting on).
  const relayBadge = el('span', { class: 'relay-badge hidden', title: '' });
  relayBadge.append(iconEl('prompt', 12), el('span', {}, RELAY_DISPLAY_NAME));
  sendRow.append(agentBtn, relayBadge, modelBtn, btnSend);
  box.append(input, sendRow);
  composer.append(attachBar, queueSec, box, suggest);

  // Chatbox skeleton for first boot: the live composer normally mounts with
  // the panel, so a boot would otherwise show an empty transcript above a
  // ready-to-type box. Swap it in until the initial session load settles.
  const composerSkel = el('div', { class: 'composer composer-skel hidden' });
  const skelBox = el('div', { class: 'composer-box skel-box' });
  const skelLines = el('div', { class: 'skel-lines' });
  skelLines.append(
    el('span', { class: 'skel-line', style: 'width:66%' }),
    el('span', { class: 'skel-line', style: 'width:40%' }),
  );
  skelBox.append(skelLines, el('span', { class: 'skel-send' }));
  composerSkel.append(skelBox);

  panel.append(sessSection, perms, quests, chatScroll, errBox, busyRow, todosSec, changesSec, composerSkel, composer);

  // --- attachments (opencode-style): images inline, files as @mentions ---
  interface ImgAttach { filename: string; mime: string; dataUrl: string }
  let imgAttaches: ImgAttach[] = [];

  const paintAttach = () => {
    attachBar.innerHTML = '';
    attachBar.classList.toggle('hidden', imgAttaches.length === 0);
    imgAttaches.forEach((a, i) => {
      const chip = el('span', { class: 'attach-chip' });
      const thumb = el('img', { class: 'attach-thumb', src: a.dataUrl, alt: a.filename, title: 'Click to expand' }) as HTMLImageElement;
      thumb.onclick = () => openLightbox(a.dataUrl, a.filename);
      chip.append(thumb, el('span', { class: 'attach-name' }, a.filename));
      const x = el('button', { class: 'attach-x', title: 'Remove attachment' }) as HTMLButtonElement;
      x.append(iconEl('x', 11));
      x.onclick = () => {
        imgAttaches = imgAttaches.filter((_, j) => j !== i);
        paintAttach();
      };
      chip.append(x);
      attachBar.append(chip);
    });
    paintSendBtn();
  };

  const insertFileMention = (absPath: string) => {
    const root = agentStore.get().root || '';
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    const fwd = absPath.replace(/\\/g, '/');
    const rel = root && norm(absPath).startsWith(norm(root) + '/') ? fwd.slice(norm(root).length + 1) : absPath;
    const mention = /\s/.test(rel) ? `@"${rel}" ` : `@${rel} `;
    const pos = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, pos) + mention + input.value.slice(pos);
    input.focus();
    autoGrow();
  };

  // Paste + drag-drop (opencode-style): images attach inline, other files
  // become @mentions. One shared router for picker/paste/drop.
  const blobToDataUrl = (b: Blob) =>
    new Promise<string>((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result ?? ''));
      fr.onerror = () => rej(new Error('unreadable'));
      fr.readAsDataURL(b);
    });

  interface PickedFile { name: string; path?: string; size: number; blob?: Blob | null }

  const addPickedFiles = async (files: PickedFile[]) => {
    for (const f of files) {
      const name = f.name || 'pasted-image.png';
      const route = classifyAttachFile(name, f.size);
      if (route === 'skip') continue;
      if (route === 'too-large') {
        hooks.toast(`${name} is too large to attach (8 MB max).`, 'error');
        continue;
      }
      if (route === 'image') {
        try {
          if (f.path) {
            const r = await fsApi.readExternal(f.path);
            imgAttaches.push({ filename: r.name, mime: r.mime, dataUrl: `data:${r.mime};base64,${r.base64}` });
          } else if (f.blob) {
            const dataUrl = await blobToDataUrl(f.blob);
            imgAttaches.push({ filename: name, mime: dataUrl.slice(5, dataUrl.indexOf(';')), dataUrl });
          } else {
            hooks.toast(`Cannot attach ${name}: no image data.`, 'error');
          }
        } catch (e) {
          hooks.toast(`Cannot attach ${name}: ${(e as Error).message}`, 'error');
        }
      } else if (f.path) {
        insertFileMention(f.path);
      } else {
        hooks.toast(`Cannot attach ${name}: drag the file in or use the attach button.`, 'error');
      }
    }
    paintAttach();
  };

  const domFiles = (list: FileList | File[] | undefined): PickedFile[] =>
    [...(list ?? [])].map((f) => ({
      name: f.name,
      path: (f as File & { path?: string }).path,
      size: f.size,
      blob: f,
    }));

  input.addEventListener('paste', (e) => {
    const files = domFiles(e.clipboardData?.files);
    if (!files.length) return; // plain text — let it through
    e.preventDefault();
    void addPickedFiles(files);
  });

  let dragDepth = 0;
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  composer.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    composer.classList.add('drag-over');
  });
  composer.addEventListener('dragover', (e) => {
    if (composer.classList.contains('drag-over')) e.preventDefault();
  });
  composer.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) composer.classList.remove('drag-over');
  });
  composer.addEventListener('drop', (e) => {
    dragDepth = 0;
    composer.classList.remove('drag-over');
    const files = domFiles(e.dataTransfer?.files);
    if (!files.length) return;
    e.preventDefault();
    void addPickedFiles(files).finally(() => input.focus());
  });

  const paintModelBtn = () => {
    const s = agentStore.get();
    const models = listSelectableModels();
    // Identity key (not length): provider metadata refreshes can swap the
    // list 1:1 (same count, different IDs) — a stale option list then shows
    // a blank for the picked model. Fresh-download symptom exactly.
    const key = modelListKey(models);
    if (modelBtn.dataset.key !== key) {
      modelBtn.innerHTML = '';
      modelBtn.append(el('span', { class: 'model-name' }, 'Auto'));
      const chev = el('span', { class: 'dd-chev' });
      chev.append(iconEl('chevD', 12));
      modelBtn.append(chev);
      modelBtn.dataset.key = key;
    }
    const cur = s.model ? `${s.model.providerID}/${s.model.modelID}` : '';
    const name = s.model ? s.model.modelID : 'Auto';
    const modelNameSpan = modelBtn.querySelector('.model-name') as HTMLSpanElement;
    modelNameSpan.textContent = name;
    modelBtn.title = s.model ? `Model: ${cur}` : 'Model: auto (Kilo Code default)';
    modelBtn.onclick = (e) => {
      e.stopPropagation();
      void showModelPicker();
    };
  };

  /** Qoder-style anchoring: open below the trigger, flip above when the
   *  viewport would clip it, clamp horizontally. Call after the dropdown
   *  is in the DOM (its measured size drives the flip). */
  const placePicker = (dropdown: HTMLElement, rect: DOMRect) => {
    const r = dropdown.getBoundingClientRect();
    if (rect.bottom + 6 + r.height > window.innerHeight - 8) {
      dropdown.style.top = Math.max(8, rect.top - 6 - r.height) + 'px';
    }
    const wantLeft = parseFloat(dropdown.style.left);
    const left = Number.isFinite(wantLeft) ? wantLeft : rect.left;
    dropdown.style.left = Math.max(8, Math.min(left, window.innerWidth - r.width - 8)) + 'px';
  };

  /** Open a Qoder-style custom dropdown model picker below the model button. Accessible. */
  let modelPickerDropdown: HTMLElement | null = null;
  const showModelPicker = async () => {
    if (modelPickerDropdown) { closeModelPicker(); return; }
    const s = agentStore.get();
    // Ensure provider models are loaded before showing the picker
    if (!s.providerModels || s.providerModels.length === 0) {
      await loadMeta();
    }
    const s2 = agentStore.get();
    const models = listSelectableModels();
    const rect = modelBtn.getBoundingClientRect();

    const dropdown = el('div', { class: 'model-picker-dropdown', role: 'listbox', 'aria-label': 'Model' });
    dropdown.style.left = rect.left + 'px';
    dropdown.style.top = (rect.bottom + 6) + 'px';
    dropdown.style.width = rect.width + 'px';
    modelBtn.classList.add('open');

    // Qoder menu: one flat list under a single "Models" header.
    dropdown.append(el('div', { class: 'model-picker-head' }, 'Models'));

    const body = el('div', { class: 'model-picker-body', role: 'presentation' });
    const curModel = s2.model;
    const rows: HTMLElement[] = [];
    let selectedIndex = -1;
    for (let i = 0; i < models.length; i++) {
      const m = models[i];
      const entry = s2.providerModels.find((pm) => pm.providerID === m.providerID && pm.modelID === m.modelID);
      const isSelected = curModel && curModel.providerID === m.providerID && curModel.modelID === m.modelID;
      if (isSelected) selectedIndex = i;
      const row = el('div', {
        class: `model-picker-row${isSelected ? ' is-selected' : ''}`,
        role: 'option',
        'aria-selected': String(isSelected),
        tabindex: isSelected ? '0' : '-1',
        'aria-label': m.modelID + (typeof entry?.limit === 'number' ? ', context ' + entry.limit.toLocaleString() + ' tokens' : '') + (isFreeModel(m.providerID, m.modelID) || entry?.isFree === true ? ', free' : ''),
      }) as HTMLDivElement;
      const info = el('div', { class: 'model-picker-info' });
      info.append(el('span', { class: 'model-picker-name' }, m.modelID));
      // "Free" marks no-cost models (kilo's flag, else the explicit :free id).
      const isFree = entry?.isFree === true || isFreeModel(m.providerID, m.modelID);
      if (isFree) {
        info.append(el('span', { class: 'model-picker-free' }, 'Free'));
      }
      const right = el('div', { class: 'model-picker-right' });
      // Qoder edit affordance: opens this model's settings when Kilo exposes
      // any (context window, reasoning variants). Never selects the row.
      const btnEdit = el('button', { class: 'model-picker-edit', title: 'Edit model settings' }) as HTMLButtonElement;
      btnEdit.append(iconEl('pencil', 13));
      btnEdit.onclick = (e) => {
        e.stopPropagation();
        closeModelPicker();
        void showModelSettings(m);
      };
      btnEdit.onkeydown = (e) => { e.stopPropagation(); };
      right.append(btnEdit);
      // Qoder marks the picked row with a check, not a stripe on the edge.
      if (isSelected) {
        const ck = el('span', { class: 'model-picker-check' });
        ck.append(iconEl('check', 13));
        right.append(ck);
      }
      row.append(info, right);
      const select = () => {
        applyModelSelection(`${m.providerID}/${m.modelID}`);
        paintModelBtn();
        closeModelPicker();
      };
      row.onclick = select;
      row.onkeydown = (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); }
      };
      rows.push(row);
      body.append(row);
    }
    dropdown.append(body);

    const backdrop = el('div', { class: 'model-picker-backdrop' });
    backdrop.onclick = () => closeModelPicker();
    const container = el('div', { class: 'model-picker-container' });
    container.append(backdrop, dropdown);
    document.body.append(container);
    placePicker(dropdown, rect);
    requestAnimationFrame(() => dropdown.classList.add('open'));
    modelPickerDropdown = container;

    // Focus the selected row or first row
    const focusRow = (idx: number) => {
      rows.forEach((r, i) => { r.setAttribute('tabindex', i === idx ? '0' : '-1'); });
      rows[idx]?.focus();
    };
    if (selectedIndex >= 0) focusRow(selectedIndex);
    else if (rows.length > 0) focusRow(0);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { closeModelPicker(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        let idx = rows.findIndex(r => r.getAttribute('tabindex') === '0');
        if (idx < 0) idx = 0;
        if (e.key === 'ArrowDown') idx = (idx + 1) % rows.length;
        else idx = (idx - 1 + rows.length) % rows.length;
        focusRow(idx);
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const active = rows.find(r => r.getAttribute('tabindex') === '0');
        active?.click();
      }
    };
    document.addEventListener('keydown', onKey);
    (container as any)._onKey = onKey;
  };

  const closeModelPicker = () => {
    if (modelPickerDropdown) {
      document.removeEventListener('keydown', (modelPickerDropdown as any)._onKey);
      modelPickerDropdown.remove();
      modelPickerDropdown = null;
      modelBtn.classList.remove('open');
      modelBtn.focus();
    }
  };

  /** Show model settings dialog to edit context size and thinking (if kilo allows). */
  const showModelSettings = async (m: ReturnType<typeof listSelectableModels>[number]) => {
    const s = agentStore.get();
    const entry = s.providerModels.find((pm) => pm.providerID === m.providerID && pm.modelID === m.modelID);
    const overlay = el('div', { class: 'model-settings-overlay' });
    const dialog = el('div', { class: 'model-settings-dialog' });
    const head = el('div', { class: 'model-settings-head' });
    head.append(el('span', { class: 'model-settings-title' }, 'Model Settings'));
    const btnClose = el('button', { class: 'icon-btn', title: 'Close (Esc)' }) as HTMLButtonElement;
    btnClose.append(iconEl('x', 15));
    btnClose.onclick = () => closeModelSettings();
    head.append(btnClose);
    dialog.append(head);
    const body = el('div', { class: 'model-settings-body' });
    body.append(el('h3', { class: 'model-settings-h3' }, m.modelID));
    // Context size (read-only display from kilo metadata)
    if (typeof entry?.limit === 'number') {
      const row = el('div', { class: 'model-settings-row' });
      row.append(el('span', { class: 'model-settings-label' }, 'Context window'));
      row.append(el('span', { class: 'model-settings-value' }, `${entry.limit.toLocaleString()} tokens`));
      body.append(row);
    }
    // Thinking / reasoning variants
    const variants = entry?.variants ?? [];
    if (variants.length) {
      const row = el('div', { class: 'model-settings-row' });
      row.append(el('span', { class: 'model-settings-label' }, 'Reasoning effort'));
      const sel = el('select', { class: 'model-settings-sel' }) as HTMLSelectElement;
      sel.append(el('option', { value: '' }, 'Default') as HTMLOptionElement);
      for (const v of variants) sel.append(el('option', { value: v }, v[0].toUpperCase() + v.slice(1)) as HTMLOptionElement);
      const saved = readSettings().effort;
      sel.value = saved && variants.includes(saved) ? saved : '';
      sel.onchange = () => {
        const settings = readSettings();
        settings.effort = sel.value || null;
        writeSettings(settings);
      };
      row.append(sel);
      body.append(row);
    }
    // Free status
    if (entry?.isFree === true) {
      const row = el('div', { class: 'model-settings-row' });
      row.append(el('span', { class: 'model-settings-label' }, 'Pricing'));
      row.append(el('span', { class: 'model-settings-value is-free' }, 'Free'));
      body.append(row);
    }
    dialog.append(body);
    overlay.append(dialog);
    document.body.append(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));
    modelSettingsOverlay = overlay;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeModelSettings(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeModelSettings(); });
    (overlay as any)._onKey = onKey;
  };

  let modelSettingsOverlay: HTMLElement | null = null;
  const closeModelSettings = () => {
    if (modelSettingsOverlay) {
      document.removeEventListener('keydown', (modelSettingsOverlay as any)._onKey);
      modelSettingsOverlay.remove();
      modelSettingsOverlay = null;
    }
  };
  // Agent picker (opencode agents): options come from the loaded agent list.
  const AGENT_ICONS: Record<string, IconName> = {
    build: 'spark',
    analyze: 'search',
    write: 'pencil',
    review: 'check',
    plan: 'compass',
    debug: 'prompt',
    ask: 'dot',
  };
  const paintAgentBtn = () => {
    const s = agentStore.get();
    const agents = s.agents ?? [];
    const key = agents.map((a) => a.name).join(',');
    if (agentBtn.dataset.key !== key) {
      agentBtn.dataset.key = key;
    }
    const cur = s.agent || agents[0]?.name || 'build';
    const name = cur.charAt(0).toUpperCase() + cur.slice(1);
    const icon = AGENT_ICONS[cur] || 'compass';
    agentBtn.innerHTML = '';
    agentBtn.append(iconEl(icon, 14), el('span', { class: 'agent-name' }, name));
    const chev = el('span', { class: 'dd-chev' });
    chev.append(iconEl('chevD', 12));
    agentBtn.append(chev);
    agentBtn.title = s.agent ? `Agent: ${cur}` : 'Agent: default';
    agentBtn.onclick = (e) => {
      e.stopPropagation();
      void showAgentPicker();
    };
  };

  /** Open agent picker dropdown with icons (Qoder-style, accessible). */
  let agentPickerDropdown: HTMLElement | null = null;
  const showAgentPicker = async () => {
    if (agentPickerDropdown) { closeAgentPicker(); return; }
    const s = agentStore.get();
    const agents = s.agents ?? [];
    const rect = agentBtn.getBoundingClientRect();

    const dropdown = el('div', { class: 'model-picker-dropdown', role: 'listbox', 'aria-label': 'Agent' });
    dropdown.style.left = rect.left + 'px';
    dropdown.style.top = (rect.bottom + 6) + 'px';
    dropdown.style.width = rect.width + 'px';
    agentBtn.classList.add('open');

    const body = el('div', { class: 'model-picker-body', role: 'presentation' });
    const rows: HTMLElement[] = [];
    let selectedIndex = -1;
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      const iconName = AGENT_ICONS[a.name] || 'compass';
      const isSelected = s.agent === a.name;
      if (isSelected) selectedIndex = i;
      const row = el('div', {
        class: `model-picker-row${isSelected ? ' is-selected' : ''}`,
        role: 'option',
        'aria-selected': String(isSelected),
        tabindex: isSelected ? '0' : '-1',
        'aria-label': a.name.charAt(0).toUpperCase() + a.name.slice(1) + (a.mode ? ', ' + a.mode : ''),
      }) as HTMLDivElement;
      const info = el('div', { class: 'model-picker-info' });
      info.append(iconEl(iconName, 14), el('span', { class: 'model-picker-name' }, a.name.charAt(0).toUpperCase() + a.name.slice(1)));
      row.append(info);
      if (isSelected) {
        const ck = el('span', { class: 'model-picker-check' });
        ck.append(iconEl('check', 13));
        row.append(ck);
      }
      const select = () => {
        const settings = readSettings();
        settings.agent = a.name;
        writeSettings(settings);
        agentStore.set({ agent: a.name });
        paintAgentBtn();
        closeAgentPicker();
      };
      row.onclick = select;
      row.onkeydown = (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); }
      };
      rows.push(row);
      body.append(row);
    }
    dropdown.append(body);

    const backdrop = el('div', { class: 'model-picker-backdrop' });
    backdrop.onclick = () => closeAgentPicker();
    const container = el('div', { class: 'model-picker-container' });
    container.append(backdrop, dropdown);
    document.body.append(container);
    placePicker(dropdown, rect);
    requestAnimationFrame(() => dropdown.classList.add('open'));
    agentPickerDropdown = container;

    const focusRow = (idx: number) => {
      rows.forEach((r, i) => { r.setAttribute('tabindex', i === idx ? '0' : '-1'); });
      rows[idx]?.focus();
    };
    if (selectedIndex >= 0) focusRow(selectedIndex);
    else if (rows.length > 0) focusRow(0);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { closeAgentPicker(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        let idx = rows.findIndex(r => r.getAttribute('tabindex') === '0');
        if (idx < 0) idx = 0;
        if (e.key === 'ArrowDown') idx = (idx + 1) % rows.length;
        else idx = (idx - 1 + rows.length) % rows.length;
        focusRow(idx);
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const active = rows.find(r => r.getAttribute('tabindex') === '0');
        active?.click();
      }
    };
    document.addEventListener('keydown', onKey);
    (container as any)._onKey = onKey;
  };

  const closeAgentPicker = () => {
    if (agentPickerDropdown) {
      document.removeEventListener('keydown', (agentPickerDropdown as any)._onKey);
      agentPickerDropdown.remove();
      agentPickerDropdown = null;
      agentBtn.classList.remove('open');
      agentBtn.focus();
    }
  };

  agentBtn.onclick = () => void showAgentPicker();

  // opencode TUI built-ins the server doesn't expose as /commands.
  // 1:1 behavior: compact/undo/redo/share/unshare act, models/agents/help
  // open the matching UI.
  const LOCAL_COMMANDS: Record<string, { description: string; run: (args: string) => Promise<void> }> = {
    compact: {
      description: 'Summarize the session to free context',
      run: async () => {
        const id = agentStore.get().activeId;
        if (!id) {
          hooks.toast('Open or start a session first.', 'error');
          return;
        }
        const ok = await compactSession(id);
        if (!ok && !agentStore.get().error) hooks.toast('Pick a model first (composer model picker).', 'error');
      },
    },
    undo: {
      description: 'Revert the last message and restore files',
      run: async () => {
        const s = agentStore.get();
        if (!s.activeId) return;
        const lastUser = [...s.messages].reverse().find((m) => String(m?.info?.role ?? '').toLowerCase() === 'user' && m?.info?.id);
        if (!lastUser?.info?.id) {
          hooks.toast('Nothing to undo.', 'error');
          return;
        }
        try {
          await revertMessage(s.activeId, String(lastUser.info.id));
          hooks.toast('Reverted — Unrevert (clock button) undoes this.', 'info');
        } catch (e) {
          hooks.toast(`Undo failed: ${(e as Error).message}`, 'error');
        }
      },
    },
    redo: {
      description: 'Restore messages hidden by revert',
      run: async () => {
        const id = agentStore.get().activeId;
        if (!id) return;
        try {
          await unrevertSession(id);
          hooks.toast('Reverted messages restored.', 'info');
        } catch (e) {
          hooks.toast(`Redo failed: ${(e as Error).message}`, 'error');
        }
      },
    },
    share: {
      description: 'Publish a public link to this session',
      run: async () => {
        const id = agentStore.get().activeId;
        if (!id) return;
        try {
          const url = await shareSession(id);
          if (!url) {
            hooks.toast('Shared, but the server returned no link.', 'error');
            return;
          }
          const ok = await copyText(url);
          hooks.toast(ok ? `Session shared — link copied: ${url}` : `Session shared: ${url}`, ok ? 'info' : 'error');
        } catch (e) {
          hooks.toast(`Share failed: ${(e as Error).message}`, 'error');
        }
      },
    },
    unshare: {
      description: 'Remove the public link',
      run: async () => {
        const id = agentStore.get().activeId;
        if (!id) return;
        try {
          await unshareSession(id);
          hooks.toast('Session unshared.', 'info');
        } catch (e) {
          hooks.toast(`Unshare failed: ${(e as Error).message}`, 'error');
        }
      },
    },
    models: {
      description: 'Open model settings',
      run: async () => {
        hooks.onOpenSettings?.();
      },
    },
    agents: {
      description: 'Open agent settings',
      run: async () => {
        hooks.onOpenSettings?.();
      },
    },
    help: {
      description: 'Keyboard shortcuts',
      run: async () => {
        hooks.onOpenPalette?.('help');
      },
    },
  };

  let sendArmed = false;
  const doSend = async () => {
    // Double-fire guard: Enter-key repeat and Enter+click races land here in
    // the same tick — the second send would duplicate the turn (or queue a
    // phantom copy). The text stays intact for an intentional resend.
    if (sendArmed) return;
    sendArmed = true;
    try {
      await doSendInner();
    } finally {
      sendArmed = false;
    }
  };
  const doSendInner = async () => {
    const v = input.value;
    if (!v.trim() && !imgAttaches.length) return;
    const busy = agentStore.get().busy;
    // Slash commands go to the command endpoint (server list) or the local
    // TUI-parity map — never the prompt endpoint.
    const slash = !imgAttaches.length ? parseSlashCommand(v) : null;
    if (slash && busy) {
      hooks.toast('Let the run finish (or Stop it) before running commands.', 'error');
      return; // keep the text so it can run right after
    }
    if (slash) {
      // /skill:<name> — load a skill's instructions into this turn.
      const skillM = /^skill:(.+)$/.exec(slash.name);
      if (skillM) {
        const skills = await loadSkills().catch(() => []);
        const sk = skills.find((x) => x.name === skillM[1]);
        if (!sk) {
          hooks.toast(`Unknown skill: ${skillM[1]}`, 'error');
          return;
        }
        pushComposerHist(v.trim());
        input.value = '';
        autoGrow();
        suggest.classList.add('hidden');
        await sendMessage(
          `Use the "${sk.name}" skill for this task. Skill instructions:\n\n${sk.body}${slash.args ? `\n\nTask: ${slash.args}` : ''}`,
        );
        return;
      }
      const local = LOCAL_COMMANDS[slash.name];
      if (local) {
        pushComposerHist(v.trim());
        input.value = '';
        autoGrow();
        suggest.classList.add('hidden');
        await local.run(slash.args);
        return;
      }
      const known = await loadCommands().catch(() => []);
      if (known.length && !known.some((c) => c.name === slash.name)) {
        hooks.toast(`Unknown command: /${slash.name}`, 'error');
        return; // keep the text so it can be fixed
      }
      pushComposerHist(v.trim());
      input.value = '';
      autoGrow();
      suggest.classList.add('hidden');
      await sendCommand(slash.name, slash.args);
      return;
    }
    if (agentStore.get().busy) {
      // Queue (opencode behavior): the run is busy, so this waits its turn
      // instead of stacking onto the live run or being dropped.
      const id = agentStore.get().activeId;
      if (!id) return; // no session — keep the text
      const files = imgAttaches.map((a) => ({ mime: a.mime, filename: a.filename, url: a.dataUrl }));
      imgAttaches = [];
      paintAttach();
      input.value = '';
      autoGrow();
      pushComposerHist(v);
      const n = enqueueFollowUp(id, v, files);
      hooks.toast(`Queued (#${n}) — sends when the run finishes.`, 'info');
      paint();
      return;
    }
    const files = imgAttaches.map((a) => ({ mime: a.mime, filename: a.filename, url: a.dataUrl }));
    imgAttaches = [];
    paintAttach();
    input.value = '';
    autoGrow();
    pushComposerHist(v);
    void sendMessage(v, files);
  };
  btnSend.onclick = () => void doSend();

  const autoGrow = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  };
  input.addEventListener('input', () => {
    autoGrow();
    histIdx = -1; // typing abandons history navigation
    paintSendBtn();
    void updateSuggest();
  });

  // @file + /command autocomplete
  let suggestIdx = 0;
  let suggestItems: Array<{ path: string; sub?: string; kind: 'file' | 'cmd' }> = [];
  const paintSuggest = () => {
    suggest.innerHTML = '';
    suggestItems.forEach((it, i) => {
      const b = el('button', { class: `suggest-item${i === 0 ? ' active' : ''}` }) as HTMLButtonElement;
      b.append(iconEl(it.kind === 'cmd' ? 'prompt' : 'file', 13), el('span', {}, it.path));
      if (it.sub) b.append(el('span', { class: 'suggest-sub' }, it.sub));
      b.onmousedown = (e) => {
        e.preventDefault();
        insertSuggest(it);
      };
      suggest.append(b);
    });
    suggest.classList.toggle('hidden', suggestItems.length === 0);
  };
  const updateSuggest = async () => {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const cmdM = /^\/([A-Za-z0-9_-]*)$/.exec(before);
    if (cmdM) {
      // Leading-slash command being typed: server list + local TUI-parity
      // commands, so /compact & co complete even offline from the server.
      try {
        const list = await loadCommands().catch(() => []);
        const seen = new Set(list.map((c) => c.name));
        const local = Object.entries(LOCAL_COMMANDS)
          .filter(([name]) => !seen.has(name))
          .map(([name, c]) => ({ name, description: c.description }));
        // Skills surface as /skill:<name> (load instructions into the turn).
        const skills = await loadSkills().catch(() => []);
        const skillCmds = skills
          .filter((sk) => !seen.has(`skill:${sk.name}`))
          .map((sk) => ({ name: `skill:${sk.name}`, description: sk.description || 'Load skill instructions' }));
        const all = [
          ...local.map((c) => ({ name: c.name, description: c.description })),
          ...skillCmds,
          ...list.map((c) => ({ name: c.name, description: typeof c.description === 'string' ? c.description : '' })),
        ];
        const q = cmdM[1].toLowerCase();
        suggestItems = all
          .filter((c) => c.name.toLowerCase().startsWith(q))
          .slice(0, 8)
          .map((c) => ({ path: `/${c.name}`, sub: (c.description ?? '').slice(0, 80), kind: 'cmd' as const }));
        suggestIdx = 0;
        paintSuggest();
      } catch { /* ignore */ }
      return;
    }
    const m = before.match(/@([A-Za-z0-9_./\\-]*)$/);
    if (!m) {
      suggest.classList.add('hidden');
      return;
    }
    try {
      const r = await fsApi.find(m[1] || '', 8);
      suggestItems = r.results.map((x) => ({ path: x.path, kind: 'file' as const }));
      suggestIdx = 0;
      if (!suggestItems.length) {
        suggest.classList.add('hidden');
        return;
      }
      paintSuggest();
    } catch { /* ignore */ }
  };
  const insertSuggest = (it: { path: string; kind: 'file' | 'cmd' }) => {
    const pos = input.selectionStart ?? input.value.length;
    const after = input.value.slice(pos);
    if (it.kind === 'cmd') {
      const before = input.value.slice(0, pos).replace(/\/[A-Za-z0-9_-]*$/, `${it.path} `);
      input.value = before + after;
    } else {
      insertMention(it.path);
      return;
    }
    suggest.classList.add('hidden');
    input.focus();
    autoGrow();
  };
  const insertMention = (path: string) => {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos).replace(/@[A-Za-z0-9_./\\-]*$/, `@${path} `);
    input.value = before + input.value.slice(pos);
    suggest.classList.add('hidden');
    input.focus();
    autoGrow();
  };
  input.addEventListener('keydown', (e) => {
    if (!suggest.classList.contains('hidden') && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab' || e.key === 'Enter')) {
      if (e.key === 'Enter' && e.shiftKey) return; // allow newline
      e.preventDefault();
      if (e.key === 'ArrowDown') suggestIdx = Math.min(suggestIdx + 1, suggestItems.length - 1);
      else if (e.key === 'ArrowUp') suggestIdx = Math.max(suggestIdx - 1, 0);
      else if (suggestItems[suggestIdx]) insertSuggest(suggestItems[suggestIdx]);
      suggest.querySelectorAll('.suggest-item').forEach((n, i) => n.classList.toggle('active', i === suggestIdx));
      return;
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey) {
      // History is gated on an empty box (or mid-navigation): with text
      // present, arrows fall through to normal cursor movement.
      if (histIdx === -1 && input.value.trim() !== '') return;
      e.preventDefault();
      const dir = e.key === 'ArrowUp' ? 'up' : 'down';
      if (dir === 'up' && histIdx === -1) histDraft = input.value;
      histIdx = stepHistory(histList.length, histIdx, dir as 'up' | 'down');
      input.value = histIdx === -1 ? histDraft : (histList[histIdx] ?? '');
      autoGrow();
      suggest.classList.add('hidden');
      input.selectionStart = input.selectionEnd = input.value.length;
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void doSend();
    }
  });

  btnNew.onclick = () => void createSession().catch((e) => hooks.toast(e.message, 'error'));
  btnDel.onclick = () => {
    void (async () => {
      const id = agentStore.get().activeId;
      if (!id) return;
      const sess = agentStore.get().sessions.find((x) => x.id === id);
      if (readSettings().confirmDelete) {
        const ok = await confirmDialog({
          title: 'Delete session?',
          message: `Delete "${sess?.title || 'Untitled'}" and all its messages? This cannot be undone.`,
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
      }
      void deleteSession(id).catch((e) => hooks.toast(e.message, 'error'));
    })();
  };
  btnUnrevert.onclick = () => {
    const id = agentStore.get().activeId;
    if (!id) return;
    void unrevertSession(id)
      .then(() => hooks.toast('Reverted messages restored.', 'info'))
      .catch((e) => hooks.toast(`Unrevert failed: ${(e as Error).message}`, 'error'));
  };

// Sessions the user collapsed in Todos (new sessions default open).
const todosCollapsed = new Set<string>();
// Question wizard state (survives repaints): step + picks per question key.
const questStep = new Map<string, number>();
// Approvals currently being answered (per-card busy: buttons disable while
// the POST is in flight, and repaints can't resurrect a live click — the
// Set outlives any single paint the way questStep does).
const permBusy = new Set<string>();
const questPicks = new Map<string, Map<number, string>>();
// Sessions the user explicitly toggled (auto-collapse only fires before that).
const todosTouched = new Set<string>();
const changesTouched = new Set<string>();

function paintTodos() {
  const s = agentStore.get();
  // Completed todos clear automatically (Cursor-like: only open work shows).
  const todos = (s.todos ?? []).filter((t) => String(t.status ?? '').toLowerCase() !== 'completed');
  todosSec.classList.toggle('hidden', todos.length === 0);
  if (!todos.length) return;
  const { label } = todoProgress(todos);
  todosTitle.textContent = label;
  const id = s.activeId ?? '';
  // Fully-done checklists start collapsed (one line, not a wall of checks).
  const allDone = todos.every((t) => String(t.status ?? '').toLowerCase() === 'completed');
  const collapsed = todosCollapsed.has(id) || (!todosTouched.has(id) && allDone);
  todosSec.classList.toggle('collapsed', collapsed);
  todosList.classList.toggle('hidden', collapsed);
  todosList.innerHTML = '';
  for (const t of todos) {
    const st = String(t.status ?? '').toLowerCase();
    const row = el('div', { class: `todo-row is-${st || 'pending'}` });
    const box = el('span', { class: 'todo-box' });
    // Zero-glyph states (chrome must stay emoji/dingbat-free for the dom
    // probe): completed draws a CSS check, in-progress a dot, the rest an
    // empty box — text style carries completed vs cancelled.
    if (st === 'completed') box.append(el('span', { class: 'todo-check' }));
    else if (st === 'in_progress') box.append(el('span', { class: 'todo-dot' }));
    row.append(box, el('span', { class: 'todo-text' }, String(t.content ?? '')));
    if (t.priority && t.priority !== 'medium') row.title = `Priority: ${t.priority}`;
    todosList.append(row);
  }
}

// Write-kind truth (Cursor: "new" only for created files): git-backed
// per-file status, cached per session. 'unknown' (non-repo, missing)
// keeps the legacy 'new' badge — best effort, never blocking.
type WriteStat = 'new' | 'modified' | 'same' | 'unknown' | { a: number; d: number };

const writeStatCache = new Map<string, WriteStat>();
const writeStatFlight = new Set<string>();

function kickWriteStats(sid: string, rels: string[]) {
  const missing = [...new Set(rels)].filter((r) => {
    const k = `${sid}|${r}`;
    return !writeStatCache.has(k) && !writeStatFlight.has(k);
  });
  if (!missing.length) return;
  for (const r of missing) writeStatFlight.add(`${sid}|${r}`);
  void (async () => {
    try {
      const res = await barang().git('write-status', { paths: missing });
      if (res?.isRepo) {
        const files = ((res as { files?: Record<string, unknown> } | null)?.files ?? {}) as Record<string, unknown>;
        for (const r of missing) {
          const v = files[r];
          let ws: WriteStat = 'unknown';
          if (v === 'new' || v === 'same' || v === 'modified' || v === 'unknown') ws = v;
          else if (v && typeof (v as { additions?: unknown }).additions === 'number') {
            ws = { a: (v as { additions: number }).additions, d: Number((v as { deletions?: unknown }).deletions) || 0 };
          }
          cacheWriteStat(sid, r, ws);
        }
      } else {
        // No git here: "existed at project open" decides new vs modified.
        await fillFromSnapshot(sid, missing);
      }
    } catch {
      try {
        await fillFromSnapshot(sid, missing);
      } catch {
        for (const r of missing) cacheWriteStat(sid, r, 'unknown');
      }
    } finally {
      for (const r of missing) writeStatFlight.delete(`${sid}|${r}`);
      paintChanges();
    }
  })();
}

function cacheWriteStat(sid: string, rel: string, ws: WriteStat) {
  writeStatCache.set(`${sid}|${rel}`, ws);
  if (writeStatCache.size > 300) {
    const first = writeStatCache.keys().next().value;
    if (first !== undefined) writeStatCache.delete(first);
  }
}

// "Existed at project open" snapshot (git-less new-vs-modified). Root-keyed,
// complete-list only (a truncated walk answers nothing honestly).
let projectSnap: { root: string; files: Set<string> } | null = null;
let projectSnapFlight: Promise<Set<string> | null> | null = null;

function ensureProjectSnapshot(): Promise<Set<string> | null> {
  const root = agentStore.get().root || '';
  if (!root) return Promise.resolve(null);
  if (projectSnap && projectSnap.root === root) return Promise.resolve(projectSnap.files);
  if (!projectSnapFlight) {
    projectSnapFlight = (async () => {
      try {
        const r = await fsApi.listFiles();
        if (!r || r.truncated || !Array.isArray(r.files)) return null;
        projectSnap = { root, files: new Set(r.files) };
        return projectSnap.files;
      } catch {
        return null;
      } finally {
        projectSnapFlight = null;
      }
    })();
  }
  return projectSnapFlight;
}

async function fillFromSnapshot(sid: string, rels: string[]) {
  const snap = await ensureProjectSnapshot();
  for (const r of rels) {
    cacheWriteStat(sid, r, !snap ? 'unknown' : snap.has(r) ? 'modified' : 'new');
  }
}

/** Display status for a write-kind row (resolved or legacy). */
function writeDisplayStatus(ws: WriteStat | undefined): 'added' | 'modified' {
  if (!ws || ws === 'new' || ws === 'unknown') return 'added';
  return 'modified';
}

function appendWriteStat(stat: HTMLElement, ws: WriteStat | undefined) {
  if (!ws) {
    stat.append(el('span', { class: 'stat-pending' }, '…'));
    return;
  }
  if (ws === 'new' || ws === 'unknown') {
    stat.append(el('span', { class: 'stat-add' }, 'new'));
    return;
  }
  if (ws === 'same') {
    stat.append(el('span', { class: 'stat-same' }, 'unchanged'));
    return;
  }
  if (ws === 'modified') {
    stat.append(el('span', { class: 'stat-mod' }, 'modified'));
    return;
  }
  stat.append(
    el('span', { class: 'stat-add' }, `+${ws.a}`),
    document.createTextNode(' '),
    el('span', { class: 'stat-del' }, `−${ws.d}`),
  );
}

  function paintChanges() {
    const s = agentStore.get();
    // Run-end edge (computed once: the empty-list early return below must
    // not swallow it — queued follow-ups send even with zero file changes).
    const finished = prevBusy && !s.busy;
    prevBusy = s.busy;
    if (finished && s.activeId) {
      // Queued follow-up sends now (opencode: Enter while busy waits its turn).
      void drainQueue(s.activeId).catch(() => {});
    }
    // Changed files, derived from the session's edit/write tool calls —
    // always consistent with the loaded messages. Memoized: derivation only
    // re-runs when the message list actually changes, not on every paint.
    const lastId = s.messages.length ? String(s.messages[s.messages.length - 1]?.info?.id ?? s.messages.length) : '';
    const sig = `${s.root}|${s.messages.length}|${lastId}`;
    let changes: ChangeEntry[];
    if (sig === dcSig) {
      changes = dcOut;
    } else {
      changes = deriveSessionChanges(s.messages, s.root);
      dcSig = sig;
      dcOut = changes;
    }
    changesSec.classList.toggle('hidden', changes.length === 0);
    // Big change sets start collapsed (header + count stay visible).
    const collapsed = changesCollapsed.has(s.activeId ?? '') ||
      (!changesTouched.has(s.activeId ?? '') && changes.length > 8);
    changesSec.classList.toggle('collapsed', collapsed);
    changesList.classList.toggle('hidden', collapsed);
    if (!changes.length) {
      return;
    }
    changesCount.textContent = String(changes.length);
    changesList.innerHTML = '';
    const sid = s.activeId ?? '';
    const pending = changes.filter((d) => !isReviewed(sid, d));
    btnKeepAll.toggleAttribute('disabled', !pending.length);
    btnRejectAll.toggleAttribute('disabled', !pending.length);
    btnKeepAll.onclick = () => {
      for (const d of pending) markReviewed(sid, d);
      paintChanges();
    };
    btnRejectAll.onclick = () => void rejectAllChanges(sid, pending, hooks).finally(() => paintChanges());
    // Prune expansion/reject state for files that left the change set.
    const liveKeys = new Set(changes.map((d) => revKey(sid, d.rel)));
    for (const k of [...expandedRows]) {
      if (k.startsWith(`${sid}|`) && !liveKeys.has(k)) expandedRows.delete(k);
    }
    // Cap rendered rows (thousands of changed files must not build
    // thousands of DOM rows + icons every paint — counts stay exact).
    const shown = changes.slice(0, CHANGES_CAP);
    // Resolve write-kind truth in the background (new vs modified).
    kickWriteStats(sid, shown.filter((d) => d.kind === 'write' && !isAbsolutePath(d.rel)).map((d) => d.rel));
    for (const d of shown) {
      const ws = d.kind === 'write' && !isAbsolutePath(d.rel) ? writeStatCache.get(revKey(sid, d.rel)) : undefined;
      const dispStatus = d.kind === 'write' ? writeDisplayStatus(ws ?? 'unknown') : d.status;
      const st = diffStatus({ ...d, status: dispStatus });
      const reviewed = isReviewed(sid, d);
      const wrap = el('div', { class: `change-row-wrap${reviewed ? ' is-reviewed' : ''}` });
      const row = el('div', { class: `change-row ${st.cls}`, title: `${st.label} — click to review` });
      const main = el('button', { class: 'change-main', title: `${st.label} — click to review` }) as HTMLButtonElement;
      const stat = el('span', { class: 'change-stat' });
      if (d.kind === 'write') {
        appendWriteStat(stat, ws ?? 'unknown');
      } else {
        stat.append(
          el('span', { class: 'stat-add' }, `+${d.additions}`),
          document.createTextNode(' '),
          el('span', { class: 'stat-del' }, `−${d.deletions}`),
        );
      }
      main.append(
        iconEl(st.icon, 13),
        el('span', { class: 'change-path' }, d.rel),
        stat,
      );
      main.onclick = () => void openChangeReview(d, hooks);
      row.onclick = () => void openChangeReview(d, hooks);
      row.append(main);
      // Multi-hunk edits expand to per-hunk rejects.
      const hunks = !reviewed && d.kind === 'edit' && d.patch ? parseUnifiedPatch(d.patch) : null;
      const multi = !!hunks && hunks.length > 1;
      const rkey = revKey(sid, d.rel);
      if (multi) {
        const chev = el('button', { class: 'icon-btn change-chev', title: expandedRows.has(rkey) ? 'Hide hunks' : 'Show hunks' }) as HTMLButtonElement;
        chev.append(iconEl('chevR', 12));
        chev.classList.toggle('open', expandedRows.has(rkey));
        chev.onclick = (e) => {
          e.stopPropagation();
          if (expandedRows.has(rkey)) expandedRows.delete(rkey);
          else expandedRows.add(rkey);
          paintChanges();
        };
        row.append(chev);
      }
      if (!reviewed) {
        const bKeep = el('button', { class: 'icon-btn change-keep', title: `Keep ${d.rel}` }) as HTMLButtonElement;
        bKeep.append(iconEl('check', 13));
        bKeep.onclick = (e) => {
          e.stopPropagation();
          markReviewed(sid, d);
          paintChanges();
        };
        const bRej = el('button', { class: 'icon-btn change-reject', title: `Reject ${d.rel} (restore pre-edit)` }) as HTMLButtonElement;
        bRej.append(iconEl('x', 13));
        bRej.onclick = (e) => {
          e.stopPropagation();
          bKeep.disabled = true;
          bRej.disabled = true;
          void rejectChangeFile(sid, d, hooks).finally(() => paintChanges());
        };
        row.append(bKeep, bRej);
      } else {
        const done = el('span', { class: 'change-done', title: 'Reviewed' });
        done.append(iconEl('check', 13));
        row.append(done);
      }
      wrap.append(row);
      if (multi && hunks && expandedRows.has(rkey)) {
        const hkey = `${rkey}|${changeFp(d)}`;
        const rej = rejectedHunks.get(hkey) ?? new Set<number>();
        const list = el('div', { class: 'hunk-list' });
        hunks.forEach((h, i) => {
          const del = h.lines.filter((l) => l.k === '-').length;
          const add = h.lines.filter((l) => l.k === '+').length;
          const hr = el('div', { class: `hunk-row${rej.has(i) ? ' is-rejected' : ''}` });
          hr.append(el('span', { class: 'hunk-meta' }, `Hunk ${i + 1}/${hunks.length} · −${del} +${add}`));
          if (!rej.has(i)) {
            const b = el('button', { class: 'btn btn-sm', title: `Reject this hunk in ${d.rel}` }, 'Reject') as HTMLButtonElement;
            b.onclick = () => {
              b.disabled = true;
              void rejectChangeHunk(sid, d, i, hooks).finally(() => paintChanges());
            };
            hr.append(b);
          } else {
            hr.append(el('span', { class: 'hunk-rejected-label' }, 'Rejected'));
          }
          list.append(hr);
        });
        wrap.append(list);
      }
      changesList.append(wrap);
    }
    if (changes.length > shown.length) {
      changesList.append(el('div', { class: 'scm-none' }, `…and ${changes.length - shown.length} more (open a diff from search, or commit in batches)`));
    }
    // run finished with new (unreviewed) changes → toast once
    if (finished && pending.length) {
      hooks.toast(`Agent changed ${pending.length} file${pending.length > 1 ? 's' : ''} — see Changes.`, 'info');
    }
  }

  /** Queued follow-ups under the composer (opencode: Enter while busy
   *  waits its turn instead of dropping text). */
  function paintQueue(activeId: string | null, busy: boolean) {
    const q = activeId ? queuedFollowUps(activeId) : [];
    queueSec.classList.toggle('hidden', !q.length);
    if (!q.length) return;
    queueSec.innerHTML = '';
    queueSec.append(el('span', { class: 'queue-cap' },
      busy ? `Queued — sends when the run finishes (${q.length})` : `Queued (${q.length})`));
    q.forEach((item, i) => {
      const row = el('div', { class: 'queue-row' });
      const label = item.text.trim() || `(${item.files.length} image${item.files.length === 1 ? '' : 's'})`;
      row.append(el('span', { class: 'queue-text', title: item.text }, label));
      const x = el('button', { class: 'icon-btn queue-x', title: 'Remove from queue' }) as HTMLButtonElement;
      x.append(iconEl('x', 12));
      x.onclick = () => {
        if (activeId) removeQueuedFollowUp(activeId, i);
        paint();
      };
      row.append(x);
      queueSec.append(row);
    });
  }

  /** Send stays available while busy when there's text (it queues). */
  function paintSendBtn() {
    const empty = !input.value.trim() && !imgAttaches.length;
    btnSend.toggleAttribute('disabled', empty);
    const busy = agentStore.get().busy;
    btnSend.title = busy ? 'Queue follow-up (Enter)' : 'Send (Enter)';
    // Qoder composer voice: the prompt invites the next move, not a form.
    input.placeholder = busy ? 'Queue a follow-up…' : 'Ask, build, refactor…';
  }

  const paint = () => {
    const s = agentStore.get();
    paintModelBtn();
    paintAgentBtn();
    // CLI Relay badge: the route for the currently selected model.
    const viaRelay = relayRouteFor(s.model);
    relayBadge.classList.toggle('hidden', !viaRelay);
    if (viaRelay) {
      const auto = readSettings().opencodeRelayAuto;
      relayBadge.title = auto
        ? `${RELAY_DISPLAY_NAME}: sends go through your local kilo CLI. Auto-approves anything not denied — set deny rules in opencode.json.`
        : `${RELAY_DISPLAY_NAME}: sends go through your local kilo CLI. Auto-approve is off, so tool runs may stall on permission prompts.`;
    }
    // sessions (Cursor-style pill list) — skeleton tabs while booting.
    const cur = s.activeId;
    sessList.innerHTML = '';
    if (!sessionsBooted && !s.sessions.length) {
      for (const w of [62, 88, 48]) {
        const sk = el('div', { class: 'sess-skel' });
        sk.append(el('span', { class: 'skel-bar', style: `width:${w}px` }));
        sessList.append(sk);
      }
    }
    for (const sess of s.sessions) {
      const name = sessionDisplayTitle(sess, sess.id === cur ? s.messages : []);
      // Session strip reuses the file-tab language (.tab metrics, hairline
      // separators, active surface) — only the class name differs, so the
      // smoke harness can still tell file tabs from session tabs.
      const pill = el('button', { class: 'sess-tab' + (sess.id === cur ? ' active' : ''), title: name });
      pill.append(el('span', { class: 'sess-tab-name' }, name));
      pill.onclick = () => void selectSession(sess.id).catch((e) => hooks.toast(e.message, 'error'));
      sessList.append(pill);
    }
    // permissions
    perms.innerHTML = '';
    for (const p of s.permissions) {
      const card = el('div', { class: 'perm-card' });
      const head = el('div', { class: 'perm-head' });
      head.append(iconEl('shield', 14));
      head.append(el('span', { class: 'perm-kind' }, p.kind || 'permission'));
      head.append(el('span', { class: 'perm-sub' }, 'needs approval'));
      card.append(head);
      if (p.target) card.append(el('div', { class: 'perm-target' }, p.target));
      else if (p.title) card.append(el('div', { class: 'perm-target' }, p.title));
      if (p.detail) card.append(el('div', { class: 'perm-detail' }, p.detail));
      const row = el('div', { class: 'perm-row' });
      const bAllow = el('button', { class: 'btn btn-primary btn-sm' }, 'Allow') as HTMLButtonElement;
      const bOnce = el('button', { class: 'btn btn-sm' }, 'Allow once') as HTMLButtonElement;
      const bDeny = el('button', { class: 'btn btn-sm' }, 'Deny') as HTMLButtonElement;
      // Server enum (verified live): once | always | reject. Guarded: a
      // second click while the first POST is in flight no-ops (single-use
      // ids 404 on double-POST), and a 404-stale card drops with an info
      // note instead of an error.
      const answerPerm = (resp: PermissionResponse) => {
        if (permBusy.has(p.key)) return;
        permBusy.add(p.key);
        bAllow.disabled = bOnce.disabled = bDeny.disabled = true;
        // Optimistic: drop the card immediately so the UI responds instantly;
        // respondPermission tombstones on success, and we restore on a real
        // (non-stale) failure so the approval can be retried.
        removePermission(p.sessionID, p.permissionID);
        requestChatPaint?.();
        void respondPermission(p, resp).then((r) => {
          if (r === 'stale') hooks.toast('That approval was already resolved — card removed.', 'info');
        }).catch((e) => {
          restorePermission(p);
          requestChatPaint?.();
          hooks.toast((e as Error).message, 'error');
        }).finally(() => {
          permBusy.delete(p.key);
        });
      };
      if (permBusy.has(p.key)) {
        bAllow.disabled = bOnce.disabled = bDeny.disabled = true;
      }
      bAllow.onclick = () => answerPerm('always');
      bOnce.onclick = () => answerPerm('once');
      bDeny.onclick = () => answerPerm('reject');
      row.append(bAllow, bOnce, bDeny);
      card.append(row);
      perms.append(card);
    }
    // changed files (Cursor-style review list)
    paintChanges();
    // agent todos (server-owned checklist)
    paintTodos();
    // Agent question-tool waits: 1.18 serve has no answer route, so picking
    // an option stops the stuck run and sends the choice as a new message.
    // Multi-question asks step one at a time (opencode-style); picks and
    // step survive repaints via module maps keyed by question key.
    quests.innerHTML = '';
    const liveKeys = new Set(s.questions.map((q) => q.key));
    for (const k of [...questStep.keys()]) if (!liveKeys.has(k)) questStep.delete(k);
    for (const k of [...questPicks.keys()]) if (!liveKeys.has(k)) questPicks.delete(k);
    for (const q of s.questions) {
      const card = el('div', { class: 'quest-card' });
      const total = q.items.length;
      const step = Math.max(0, Math.min(total - 1, questStep.get(q.key) ?? 0));
      const item = q.items[step] ?? q.items[0];
      const title = el('div', { class: 'quest-title' }, total > 1 ? `Question ${step + 1} of ${total}` : (q.header || 'The agent has a question'));
      title.prepend(iconEl('help', 14));
      card.append(title);
      if (!questPicks.has(q.key)) questPicks.set(q.key, new Map());
      const picks = questPicks.get(q.key)!;
      card.append(el('div', { class: 'quest-q' }, item?.question || q.question));
      if (item && item.options.length) {
        const opts = el('div', { class: 'quest-opts' });
        item.options.forEach((o) => {
          const lab = el('label', { class: 'quest-opt' }) as HTMLLabelElement;
          const radio = el('input', { type: 'radio', name: `quest-${q.questionID}-${step}` }) as HTMLInputElement;
          radio.value = o.label;
          radio.checked = picks.get(step) === o.label;
          radio.onchange = () => {
            if (radio.checked) picks.set(step, o.label);
          };
          lab.append(radio, el('span', { class: 'quest-opt-label' }, o.label));
          if (o.description) lab.append(el('span', { class: 'quest-opt-desc' }, o.description));
          opts.append(lab);
        });
        card.append(opts);
      }
      const hasOptions = q.items.some((it) => it.options.length > 0);
      if (q.repeated) {
        card.append(el('div', { class: 'quest-warn' }, 'Asked again — the previous answer may not have registered. If it repeats, rephrase the choice in chat instead.'));
      }
      card.append(el('div', { class: 'quest-note' }, hasOptions
        ? 'Pick an option, then Send answer — this stops the run and replies with your choice.'
        : 'This question has no options — Stop the run, then reply in chat.'));
      if (total > 1) {
        const nav = el('div', { class: 'quest-nav' });
        const bBack = el('button', { class: 'btn btn-sm' }, 'Back') as HTMLButtonElement;
        bBack.toggleAttribute('disabled', step === 0);
        bBack.onclick = () => {
          questStep.set(q.key, Math.max(0, step - 1));
          requestChatPaint?.();
        };
        const dots = el('div', { class: 'qstep-dots' });
        for (let i = 0; i < total; i++) {
          dots.append(el('span', { class: `qstep-dot${i < step ? ' done' : ''}${i === step ? ' now' : ''}` }));
        }
        const bNext = el('button', { class: 'btn btn-sm' }, 'Next') as HTMLButtonElement;
        bNext.toggleAttribute('disabled', step >= total - 1);
        bNext.onclick = () => {
          questStep.set(q.key, Math.min(total - 1, step + 1));
          requestChatPaint?.();
        };
        nav.append(bBack, dots, bNext);
        card.append(nav);
      }
      const row = el('div', { class: 'perm-row' });
      if (hasOptions) {
        const bSend = el('button', { class: 'btn btn-primary btn-sm' }, total > 1 ? 'Send answers' : 'Send answer') as HTMLButtonElement;
        bSend.onclick = () => {
          bSend.toggleAttribute('disabled', true);
          void (async () => {
            try {
              const lines = q.items.map((it, qi) => {
                const pick = picks.get(qi);
                if (!pick) return null;
                const what = it.question || q.question;
                return `Answering your question "${what}": I choose "${pick}". Please continue with this answer — do not ask the same question again.`;
              }).filter((l): l is string => !!l);
              if (!lines.length) {
                hooks.toast('Pick an option first.', 'error');
                return;
              }
              // Optimistic: clear the card now so the UI updates instantly;
              // restore it if the run won't stop or the send fails.
              removeQuestion(q.sessionID, q.questionID);
              questStep.delete(q.key);
              questPicks.delete(q.key);
              requestChatPaint?.();
              if (agentStore.get().busy) await abortActive();
              if (agentStore.get().busy) {
                restoreQuestion(q);
                requestChatPaint?.();
                hooks.toast('Stop did not take — answer in chat once the run ends.', 'error');
                return;
              }
              const ok = await sendMessage(lines.join('\n'));
              if (ok) {
                markQuestionAnswered(q);
              } else {
                restoreQuestion(q);
                requestChatPaint?.();
                hooks.toast('Could not send the answer — try again from the composer.', 'error');
              }
            } finally {
              bSend.toggleAttribute('disabled', false);
            }
          })();
        };
        row.append(bSend);
      }
      const bStop = el('button', { class: 'btn btn-danger btn-sm' }, 'Stop the run');
      bStop.onclick = () => void abortActive();
      row.append(bStop);
      card.append(row);
      quests.append(card);
    }
    // messages / busy / error
    renderMessages(list, hooks);
    syncScrollBtn();
    busyRow.classList.toggle('hidden', !s.busy);
    btnContinue.classList.toggle('hidden', !(s.busy && s.relayStuck));
    if (s.busy) {
      busyTxt.textContent = relayActive()
        ? (s.lastActivity || `${RELAY_DISPLAY_NAME} working…`)
        : statusTextFor(s.status, s.statusInfo?.attempt ?? 0);
    }
  if (s.error) {
    const errText: string = s.error;
    errBox.innerHTML = '';
    errBox.append(iconEl('alert', 14), el('span', {}, errText));
    // One voice: when the transcript already renders this exact failure
    // inline, a second shouty box is pure duplication (Cursor shows it
    // once). A different inline error does NOT suppress this box.
    let dup = false;
    list.querySelectorAll('.msg-runerr').forEach((n) => {
      if (!dup && (n.textContent || '').trim() === errText) dup = true;
    });
    errBox.classList.toggle('hidden', dup);
  } else errBox.classList.add('hidden');
    paintQueue(s.activeId, s.busy);
    paintSendBtn();
    // First boot: the skeleton chatbox stands in for the live composer.
    composerSkel.classList.toggle('hidden', sessionsBooted);
    composer.classList.toggle('hidden', !sessionsBooted);
    // Last: the rows above/below the list settle the list height the pin
    // decision depends on (busy row, todos, changes, composer).
    syncChatPin(list);
  };
  const paintDebounced = debounce(paint, 120);
  requestChatPaint = paint;
  agentStore.subscribe(paintDebounced);
  paint();

  // boot data (non-fatal if opencode is unreachable — banner is handled in main.ts)
  void loadSessions()
    .catch((e) => hooks.toast(`opencode sessions: ${e.message}`, 'error'))
    .finally(() => {
      sessionsBooted = true;
      paint();
    });
}
