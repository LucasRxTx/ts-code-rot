import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { WorkspacePackage } from '../types.ts';

const NODE_MODULES = '/node_modules/';

/**
 * A read-only file system over one snapshot (a git revision or the working tree).
 * Project files come only from the snapshot map, never from disk, so a historical revision is never
 * mixed with today's working tree. The only disk reads are TypeScript's own lib `.d.ts` files and
 * `.json` files under node_modules (for `extends: "@tsconfig/..."`).
 *
 * Workspace packages are exposed through a virtual `node_modules/<name>` that maps to the package
 * folder, the way a package manager's symlinks would.
 */
export class SnapshotFs {
  readonly root: string;
  private readonly files = new Map<string, string>();
  private readonly children = new Map<string, { files: Set<string>; dirs: Set<string> }>();
  private readonly workspaces = new Map<string, string>();
  private readonly scopes = new Set<string>();
  private readonly libDir: string;

  constructor(root: string, files: ReadonlyMap<string, string>, packages: WorkspacePackage[]) {
    this.root = root;
    this.libDir = path.dirname(ts.getDefaultLibFilePath({}));
    for (const [rel, text] of files) {
      const abs = this.abs(rel);
      this.files.set(abs, text);
      this.index(abs);
    }
    for (const p of packages) {
      this.workspaces.set(p.name, this.abs(p.dir));
      if (p.name.startsWith('@')) this.scopes.add(p.name.split('/')[0]!);
    }
  }

  abs(rel: string): string {
    return rel === '' ? this.root : `${this.root}/${rel}`;
  }

  rel(abs: string): string | undefined {
    if (abs === this.root) return '';
    return abs.startsWith(this.root + '/') ? abs.slice(this.root.length + 1) : undefined;
  }

  private index(abs: string): void {
    let child = abs;
    let dir = path.posix.dirname(abs);
    let isFile = true;
    while (child !== this.root && child.length > this.root.length) {
      const entry = this.children.get(dir) ?? { files: new Set<string>(), dirs: new Set<string>() };
      this.children.set(dir, entry);
      const name = path.posix.basename(child);
      if (isFile) entry.files.add(name);
      else if (entry.dirs.has(name)) return; // the rest of the chain is already indexed
      else entry.dirs.add(name);
      isFile = false;
      child = dir;
      dir = path.posix.dirname(dir);
    }
  }

  /** Map a virtual `…/node_modules/<workspace-package>/x` path onto the package folder. */
  private map(p: string): string {
    const i = p.lastIndexOf(NODE_MODULES);
    if (i < 0 || this.workspaces.size === 0) return p;
    const rest = p.slice(i + NODE_MODULES.length);
    const segs = rest.split('/');
    const name = rest.startsWith('@') ? segs.slice(0, 2).join('/') : (segs[0] ?? '');
    const target = this.workspaces.get(name);
    return target ? target + rest.slice(name.length) : p;
  }

  private onDiskAllowed(p: string): boolean {
    return p.startsWith(this.libDir + '/') || (p.includes(NODE_MODULES) && p.endsWith('.json'));
  }

  hasProjectFile(p: string): boolean {
    return this.files.has(p);
  }

  fileExists = (p: string): boolean => {
    const m = this.map(p);
    return this.files.has(m) || (this.onDiskAllowed(m) && fs.existsSync(m));
  };

  readFile = (p: string): string | undefined => {
    const m = this.map(p);
    const text = this.files.get(m);
    if (text !== undefined) return text;
    return this.onDiskAllowed(m) && fs.existsSync(m) ? fs.readFileSync(m, 'utf8') : undefined;
  };

  directoryExists = (p: string): boolean => {
    const m = this.map(p.replace(/\/$/, ''));
    if (this.children.has(m) || m === this.root || m === this.libDir) return true;
    if (this.workspaces.size > 0 && m.endsWith('/node_modules')) return true;
    const scope = m.slice(m.lastIndexOf('/') + 1);
    return m.endsWith(`/node_modules/${scope}`) && this.scopes.has(scope);
  };

  realpath = (p: string): string => this.map(p);

  getDirectories = (p: string): string[] => [...(this.children.get(this.map(p))?.dirs ?? [])];

  getFileSystemEntries = (p: string): { files: readonly string[]; directories: readonly string[] } => {
    const entry = this.children.get(this.map(p));
    return { files: [...(entry?.files ?? [])], directories: [...(entry?.dirs ?? [])] };
  };

  getCurrentDirectory = (): string => this.root;

  /** A module resolution host that only sees the snapshot. */
  get resolutionHost(): ts.ModuleResolutionHost {
    return {
      fileExists: this.fileExists,
      readFile: this.readFile,
      directoryExists: this.directoryExists,
      realpath: this.realpath,
      getCurrentDirectory: this.getCurrentDirectory,
      getDirectories: this.getDirectories,
      useCaseSensitiveFileNames: true,
    };
  }
}
