import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';
import type { SessionSpec, StoryDocument } from './contract.js';

interface FrontMatter {
  id?: string;
  title?: string;
  required_checks?: string[];
}

// A story is pasted into the agent prompt, so both the file on disk and the
// body handed to the model need a ceiling. The scheduler caps requests at
// 1 MiB; a single story should never be able to eat that budget by itself.
export const MAX_STORY_BYTES = 1 << 20;
export const MAX_STORY_BODY = 256 * 1024;

function clampBody(body: string, label: string, warnings: string[]): string {
  if (body.length <= MAX_STORY_BODY) return body;
  warnings.push('story body truncated: ' + label);
  return body.slice(0, MAX_STORY_BODY);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseList(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).split(',').map(unquote).filter(Boolean);
  }
  return [unquote(trimmed)].filter(Boolean);
}

/** Parse the small YAML subset stories use: scalars, inline lists and block lists. */
export function parseFrontMatter(text: string): { meta: FrontMatter; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return { meta: {}, body: normalized };
  const bodyStart = normalized.indexOf('\n', end + 1);
  const header = normalized.slice(4, end);
  const body = bodyStart < 0 ? '' : normalized.slice(bodyStart + 1);
  const meta: FrontMatter = {};
  let listKey = '';
  for (const raw of header.split('\n')) {
    if (!raw.trim()) continue;
    const item = /^\s*-\s+(.*)$/.exec(raw);
    if (item && listKey) {
      const value = item[1];
      if (value !== undefined) (meta as unknown as Record<string, string[]>)[listKey]!.push(unquote(value));
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(raw);
    if (!pair) continue;
    const [, key, value] = pair;
    if (key === undefined || value === undefined) continue;
    if (!value.trim()) {
      listKey = key;
      if (key === 'required_checks') meta.required_checks = [];
      continue;
    }
    listKey = '';
    if (key === 'id') meta.id = unquote(value);
    else if (key === 'title') meta.title = unquote(value);
    else if (key === 'required_checks') meta.required_checks = parseList(value);
  }
  return { meta, body };
}

export interface StoryLoadResult {
  stories: StoryDocument[];
  warnings: string[];
}

/**
 * Resolve every story the job names. Input directories are the already
 * materialised (hash-verified) engine inputs, keyed by input name.
 */
export async function loadStories(
  spec: SessionSpec,
  inputRoots: Map<string, string>,
): Promise<StoryLoadResult> {
  const stories: StoryDocument[] = [];
  const warnings: string[] = [];
  const engineStories = spec.engine?.stories ?? [];
  for (const ref of engineStories) {
    const root = inputRoots.get(ref.input);
    if (!root) {
      warnings.push('story input is missing: ' + ref.input);
      continue;
    }
    const full = resolve(root, ref.path);
    const boundary = resolve(root) + sep;
    if (full !== resolve(root) && !full.startsWith(boundary)) {
      warnings.push('story escapes its input: ' + ref.path);
      continue;
    }
    try {
      const info = await stat(full);
      if (!info.isFile()) {
        warnings.push('story is not a file: ' + ref.path);
        continue;
      }
      if (info.size > MAX_STORY_BYTES) {
        warnings.push('story too large: ' + ref.path + ' (' + info.size + ' bytes)');
        continue;
      }
      const text = await readFile(full, 'utf8');
      const { meta, body } = parseFrontMatter(text);
      const required = [...new Set([...(meta.required_checks ?? []), ...(ref.required_checks ?? [])])];
      stories.push({
        id: meta.id || basename(full, extname(full)),
        input: ref.input,
        path: ref.path,
        title: ref.title || meta.title || ref.path,
        required_checks: required,
        events: [],
        body: clampBody(body, ref.path, warnings),
      });
    } catch (error) {
      warnings.push('story read failed: ' + ref.path + ': ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (typeof spec.story === 'string' && spec.story.trim()) {
    const { meta, body } = parseFrontMatter(spec.story);
    stories.push({
      id: meta.id || 'inline',
      input: 'session',
      path: 'inline',
      title: meta.title || spec.title,
      required_checks: [...new Set([...(meta.required_checks ?? []), ...(spec.required_checks ?? [])])],
      events: spec.events ?? [],
      body: clampBody(body, 'inline story', warnings),
    });
  }
  return { stories, warnings };
}

/** Union of every story's required checks, used for the final evaluation hint. */
export function requiredChecks(stories: StoryDocument[]): string[] {
  return [...new Set(stories.flatMap(story => story.required_checks))];
}

const CHECK_ID = /^[a-zA-Z0-9_.-]{1,80}$/;

/** Check ids a story names under its acceptance section, in markdown order. */
export function mentionedChecks(body: string): string[] {
  const found = new Set<string>();
  let inside = false;
  for (const line of body.split('\n')) {
    if (/^#{1,6}\s+/.test(line)) {
      inside = /验收检查|验收标准|acceptance/i.test(line);
      continue;
    }
    if (!inside) continue;
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!item?.[1]) continue;
    const quoted = /`([^`]{1,80})`/.exec(item[1]);
    if (quoted?.[1] && CHECK_ID.test(quoted[1].trim())) {
      found.add(quoted[1].trim());
      continue;
    }
    const leading = /^([A-Za-z][A-Za-z0-9_.-]{0,79})\s*[:：]/.exec(item[1].trim());
    if (leading?.[1]) found.add(leading[1]);
  }
  return [...found];
}

/**
 * Authoring self-check. A story may describe checks that were never declared,
 * or declare checks nobody explained. Both are warnings: the run still happens
 * and the backend keeps the final say.
 */
export function storyCheckWarnings(story: StoryDocument, explained: string[] = []): string[] {
  const mentioned = mentionedChecks(story.body);
  if (!mentioned.length) return [];
  const required = new Set(story.required_checks);
  const cover = new Set([...required, ...explained]);
  const warnings: string[] = [];
  for (const name of mentioned) {
    if (!cover.has(name)) {
      warnings.push('story ' + story.id + ' names check ' + name + ' under 验收检查 but it is not declared');
    }
  }
  for (const name of required) {
    if (!mentioned.includes(name)) {
      warnings.push('story ' + story.id + ' declares required check ' + name + ' but its 验收检查 section does not name it');
    }
  }
  return warnings;
}
