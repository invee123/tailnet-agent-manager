import { type DeviceSummary, type FileEntry, isPathWithinRoots } from '@tailnet-console/shared';
import { downloadFileUrl, listFiles, readFile, uploadFile, writeFile } from './api.js';
import { el } from './dom.js';
import './styles/files.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function parentPosixPath(p: string): string {
  if (p === '/' || !p.includes('/')) return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function joinPosixPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ICONS = {
  folder: ['M2.5 12.6V3.4c0-.5.4-.9.9-.9h3.2l1.5 2h5.4c.5 0 .9.4.9.9v7.2c0 .5-.4.9-.9.9H3.4c-.5 0-.9-.4-.9-.9Z'],
  file: ['M4.25 13.25V2.75H9L11.75 5.5v7.75H4.25Z', 'M9 2.75v2.75h2.75'],
  'file-plus': ['M4.25 13.25V2.75H9L11.75 5.5v7.75H4.25Z', 'M9 2.75v2.75h2.75', 'M8 8v3.5', 'M6.25 9.75h3.5'],
  symlink: ['M3.5 12.5 12.5 3.5', 'M6.75 3.5h5.75v5.75'],
  other: ['M8 13.25A5.25 5.25 0 1 0 8 2.75a5.25 5.25 0 0 0 0 10.5Z'],
  up: ['M8 13V3', 'M3.75 7.25 8 3l4.25 4.25'],
  refresh: ['M14 8A6 6 0 1 1 8 2c1.68 0 3.29.67 4.49 1.83L14 5.33', 'M14 2v3.34h-3.34'],
  upload: ['M2.75 10.5v2.25c0 .41.34.75.75.75h9c.41 0 .75-.34.75-.75V10.5', 'M8 2.75v7.5', 'M5.25 5.25 8 2.5l2.75 2.75'],
  alert: ['M7.28 3.05a.85.85 0 0 1 1.44 0l5.6 9.7a.85.85 0 0 1-.72 1.25H2.4a.85.85 0 0 1-.72-1.25l5.6-9.7Z', 'M8 6.75v3.25', 'M8 12.15h.01'],
  lock: ['M4.75 7.25h6.5c.55 0 1 .45 1 1v4.5c0 .55-.45 1-1 1h-6.5c-.55 0-1-.45-1-1v-4.5c0-.55.45-1 1-1Z', 'M5.75 7.25V5.5a2.25 2.25 0 0 1 4.5 0v1.75'],
} as const;

type IconName = keyof typeof ICONS;
const SVG_NS = 'http://www.w3.org/2000/svg';

function makeIcon(name: IconName, className = '', size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function kindIcon(kind: FileEntry['kind']): IconName {
  if (kind === 'dir') return 'folder';
  if (kind === 'symlink') return 'symlink';
  if (kind === 'file') return 'file';
  return 'other';
}

interface FilesState {
  icon: IconName;
  message: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
  spinner?: boolean;
}

export class FilesView {
  private device: DeviceSummary | null = null;
  private currentPath = '/';
  private deviceSelectionSeq = 0;
  private isVisible = false;
  private dirty = false;
  private uploading = false;
  private listAbortController: AbortController | null = null;
  private selectedRow: HTMLTableRowElement | null = null;
  private modalReturnFocus: HTMLElement | null = null;

  private readonly crumbs: HTMLDivElement;
  private readonly pathInput: HTMLInputElement;
  private readonly upBtn: HTMLButtonElement;
  private readonly goBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly newFileBtn: HTMLButtonElement;
  private readonly uploadBtn: HTMLButtonElement;
  private readonly uploadInput: HTMLInputElement;
  private readonly tableShell: HTMLDivElement;
  private readonly progress: HTMLDivElement;
  private readonly tbody: HTMLTableSectionElement;

  private readonly modalBackdrop: HTMLDivElement;
  private readonly modalTitle: HTMLDivElement;
  private readonly modalPathInput: HTMLInputElement;
  private readonly modalTextarea: HTMLTextAreaElement;
  private readonly modalSaveBtn: HTMLButtonElement;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
  ) {
    this.upBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn small files-icon-btn',
        title: 'Go to parent directory',
        attrs: { 'aria-label': 'Go to parent directory' },
        on: { click: () => void this.navigate(parentPosixPath(this.currentPath)) },
      },
      makeIcon('up'),
    );
    this.crumbs = el('div', { className: 'files-crumbs', attrs: { 'aria-label': 'Current path' } });
    this.refreshBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn small files-icon-btn',
        title: 'Refresh listing',
        attrs: { 'aria-label': 'Refresh listing' },
        on: { click: () => void this.navigate(this.currentPath) },
      },
      makeIcon('refresh'),
    );
    this.newFileBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn small',
        title: 'Create a new file in the current directory',
        on: {
          click: () => this.openModal(joinPosixPath(this.currentPath, 'untitled.txt'), '', true),
        },
      },
      makeIcon('file-plus'),
      'New File',
    );
    this.uploadInput = el('input', {
      type: 'file',
      className: 'hidden',
      on: { change: () => void this.handleUpload() },
    });
    this.uploadBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn small primary',
        title: 'Upload a file into the current directory',
        on: { click: () => this.uploadInput.click() },
      },
      makeIcon('upload'),
      'Upload',
    );

    const navRow = el(
      'div',
      { className: 'toolbar files-toolbar' },
      this.upBtn,
      this.crumbs,
      this.refreshBtn,
      this.newFileBtn,
      this.uploadBtn,
      this.uploadInput,
    );

    this.pathInput = el('input', {
      className: 'input grow files-path-input',
      value: '/',
      attrs: { 'aria-label': 'Remote path' },
      on: {
        keydown: (e) => {
          if (e.key === 'Enter') void this.navigate(this.pathInput.value.trim());
        },
      },
    });
    this.goBtn = el('button', {
      type: 'button',
      className: 'btn small',
      text: 'Open',
      title: 'Open the path above',
      on: { click: () => void this.navigate(this.pathInput.value.trim()) },
    });
    const pathRow = el('div', { className: 'toolbar files-toolbar' }, this.pathInput, this.goBtn);

    this.progress = el('div', { className: 'files-progress', attrs: { 'aria-hidden': 'true' } });
    this.tbody = el('tbody');
    const tableWrap = el(
      'div',
      { className: 'file-table-wrap' },
      el(
        'table',
        { className: 'file-table' },
        el(
          'thead',
          null,
          el(
            'tr',
            null,
            el('th', { text: 'Name', className: 'files-col-name', attrs: { scope: 'col' } }),
            el('th', { text: 'Kind', className: 'files-col-kind', attrs: { scope: 'col' } }),
            el('th', { text: 'Size', className: 'files-num files-col-size', attrs: { scope: 'col' } }),
            el('th', { text: 'Modified', className: 'files-num files-col-modified', attrs: { scope: 'col' } }),
            el('th', { text: 'Actions', className: 'files-actions-th', attrs: { scope: 'col' } }),
          ),
        ),
        this.tbody,
      ),
    );
    this.tableShell = el('div', { className: 'files-table-shell' }, this.progress, tableWrap);

    this.modalTitle = el('div', {
      className: 'files-modal-title',
      text: 'Edit file',
      attrs: { id: 'files-modal-title' },
    });
    this.modalPathInput = el('input', {
      className: 'input grow',
      attrs: { 'aria-label': 'Remote file path' },
    });
    this.modalSaveBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Save',
      title: 'Save file (Cmd/Ctrl+S)',
      on: { click: () => void this.saveModal() },
    });
    const modalCloseBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Close',
      on: { click: () => this.closeModal() },
    });
    this.modalTextarea = el('textarea', {
      className: 'editor-textarea',
      attrs: { 'aria-label': 'File content' },
      on: {
        keydown: (e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            this.closeModal();
            return;
          }
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            void this.saveModal();
          }
        },
      },
    });
    this.modalBackdrop = el(
      'div',
      {
        className: 'modal-backdrop hidden',
        on: {
          keydown: (e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              this.closeModal();
            }
          },
        },
      },
      el(
        'div',
        {
          className: 'modal',
          attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'files-modal-title' },
        },
        this.modalTitle,
        el('div', { className: 'toolbar' }, this.modalPathInput, this.modalSaveBtn, modalCloseBtn),
        this.modalTextarea,
      ),
    );

    container.append(navRow, pathRow, this.tableShell, this.modalBackdrop);
    this.renderCrumbs('/');
    this.syncControls();
    this.renderState({ icon: 'folder', message: 'Select a device to browse its files' });
  }

  setVisible(visible: boolean): void {
    this.isVisible = visible;
    if (visible && this.dirty && this.device && this.device.allowedOps.includes('files-read')) {
      this.dirty = false;
      void this.navigate(this.currentPath);
    }
  }

  setDevice(device: DeviceSummary | null): void {
    this.deviceSelectionSeq += 1;
    this.listAbortController?.abort();
    this.listAbortController = null;
    this.device = device;
    this.closeModal();
    this.setLoading(false);
    this.selectedRow = null;

    if (!device) {
      this.dirty = false;
      this.currentPath = '/';
      this.pathInput.value = '/';
      this.renderCrumbs('/');
      this.syncControls();
      this.renderState({ icon: 'folder', message: 'Select a device to browse its files' });
      return;
    }

    const canRead = device.allowedOps.includes('files-read');
    this.currentPath = device.allowedRoots[0] ?? '/';
    this.pathInput.value = this.currentPath;
    this.renderCrumbs(this.currentPath);
    this.syncControls();

    if (!canRead) {
      this.dirty = false;
      this.renderState({
        icon: 'lock',
        message: 'Read access is disabled for this device',
        detail: `"files-read" is not in allowedOps for ${device.hostname}`,
      });
      return;
    }
    if (this.isVisible) {
      this.dirty = false;
      void this.navigate(this.currentPath);
    } else {
      this.dirty = true;
      this.renderState({ icon: 'folder', message: 'Open the Files tab to list this directory' });
    }
  }

  updateDevice(device: DeviceSummary): void {
    if (this.device?.hostname !== device.hostname) return;
    const prevCanRead = this.device.allowedOps.includes('files-read');
    this.device = device;
    const canRead = device.allowedOps.includes('files-read');
    this.syncControls();

    if (!canRead) {
      this.dirty = false;
      this.renderState({
        icon: 'lock',
        message: 'Read access is disabled for this device',
        detail: `"files-read" is not in allowedOps for ${device.hostname}`,
      });
      return;
    }

    const firstRoot = device.allowedRoots[0];
    const rootChanged =
      firstRoot !== undefined &&
      (!isPathWithinRoots(this.currentPath, device.allowedRoots) ||
        (this.currentPath === '/' && firstRoot !== '/'));
    if (rootChanged) {
      this.currentPath = firstRoot;
      this.pathInput.value = this.currentPath;
      this.renderCrumbs(this.currentPath);
      this.dirty = true;
    } else if (!prevCanRead) {
      this.dirty = true;
    }

    if (this.isVisible && this.dirty) {
      this.dirty = false;
      void this.navigate(this.currentPath);
    }
  }

  async navigate(remotePath: string): Promise<void> {
    if (!this.device || !this.device.allowedOps.includes('files-read')) return;
    const targetHostname = this.device.hostname;
    const selectionSeq = this.deviceSelectionSeq;
    this.listAbortController?.abort();
    const controller = new AbortController();
    this.listAbortController = controller;

    const hasRows = this.tbody.querySelector('tr.files-row') !== null;
    this.setLoading(true);
    if (!hasRows) {
      this.renderState({ icon: 'file', message: `Listing ${remotePath}`, spinner: true });
    }

    const isStale = (): boolean =>
      controller.signal.aborted ||
      this.device?.hostname !== targetHostname ||
      selectionSeq !== this.deviceSelectionSeq;

    try {
      const data = await listFiles(targetHostname, remotePath, controller.signal);
      if (isStale()) return;
      this.dirty = false;
      this.currentPath = data.path;
      this.pathInput.value = data.path;
      this.renderCrumbs(data.path);
      this.renderEntries(data.entries);
    } catch (err) {
      if (isStale()) return;
      const message = err instanceof Error ? err.message : 'Failed to list files';
      this.onError(message);
      this.renderState({
        icon: 'alert',
        message: `Could not list ${remotePath}`,
        detail: message,
        actionLabel: 'Retry',
        onAction: () => void this.navigate(this.currentPath),
      });
    } finally {
      if (this.listAbortController === controller) {
        this.listAbortController = null;
        this.setLoading(false);
        this.syncControls();
      }
    }
  }

  private syncControls(): void {
    const canRead = this.device?.allowedOps.includes('files-read') ?? false;
    const canWrite = this.device?.allowedOps.includes('files-write') ?? false;
    const canUp =
      this.device !== null &&
      canRead &&
      isPathWithinRoots(parentPosixPath(this.currentPath), this.device.allowedRoots);
    this.upBtn.disabled = !canUp;
    this.goBtn.disabled = !canRead;
    this.refreshBtn.disabled = !canRead;
    this.newFileBtn.disabled = !canWrite;
    this.uploadBtn.disabled = !canWrite || this.uploading;
  }

  private setLoading(loading: boolean): void {
    this.tableShell.classList.toggle('files-loading', loading);
    this.progress.classList.toggle('active', loading);
    if (loading) this.tableShell.setAttribute('aria-busy', 'true');
    else this.tableShell.removeAttribute('aria-busy');
  }

  private renderState(state: FilesState): void {
    this.selectedRow = null;
    const body = el(
      'div',
      { className: 'files-state' },
      state.spinner
        ? el('span', { className: 'files-spinner', attrs: { 'aria-hidden': 'true' } })
        : makeIcon(state.icon, 'files-state-icon', 22),
      el('span', { className: 'files-state-message', text: state.message }),
    );
    if (state.detail) body.append(el('span', { className: 'files-state-detail', text: state.detail }));
    if (state.actionLabel && state.onAction) {
      body.append(
        el('button', {
          type: 'button',
          className: 'btn small',
          text: state.actionLabel,
          on: { click: state.onAction },
        }),
      );
    }
    this.tbody.replaceChildren(el('tr', { className: 'files-state-row' }, el('td', { colSpan: 5 }, body)));
  }

  private renderCrumbs(path: string): void {
    const segments = path.split('/').filter((s) => s.length > 0);
    const children: HTMLElement[] = [];
    if (segments.length === 0) {
      children.push(
        el('span', {
          className: 'files-crumb files-crumb-current',
          text: '/',
          attrs: { 'aria-current': 'page' },
        }),
      );
    } else {
      if (this.device !== null && isPathWithinRoots('/', this.device.allowedRoots)) {
        children.push(
          el('button', {
            type: 'button',
            className: 'files-crumb',
            text: '/',
            title: '/',
            on: { click: () => void this.navigate('/') },
          }),
        );
      }
      let acc = '';
      segments.forEach((seg, i) => {
        if (i > 0) children.push(el('span', { className: 'files-crumb-sep', text: '/', attrs: { 'aria-hidden': 'true' } }));
        acc = joinPosixPath(acc, seg);
        const target = acc;
        if (i === segments.length - 1) {
          children.push(
            el('span', {
              className: 'files-crumb files-crumb-current',
              text: seg,
              attrs: { 'aria-current': 'page' },
            }),
          );
        } else if (this.device !== null && isPathWithinRoots(target, this.device.allowedRoots)) {
          children.push(
            el('button', {
              type: 'button',
              className: 'files-crumb',
              text: seg,
              title: target,
              on: { click: () => void this.navigate(target) },
            }),
          );
        } else {
          children.push(
            el('span', {
              className: 'files-crumb files-crumb-outside',
              text: seg,
              title: target,
            }),
          );
        }
      });
    }
    this.crumbs.replaceChildren(...children);
  }

  private renderEntries(entries: FileEntry[]): void {
    if (!this.device) return;
    if (entries.length === 0) {
      const state: FilesState = { icon: 'folder', message: 'This directory is empty' };
      if (this.device.allowedOps.includes('files-write')) {
        state.actionLabel = 'New File';
        state.onAction = () => this.openModal(joinPosixPath(this.currentPath, 'untitled.txt'), '', true);
      }
      this.renderState(state);
      return;
    }

    const canWrite = this.device.allowedOps.includes('files-write');
    const hostname = this.device.hostname;
    this.selectedRow = null;
    this.tbody.replaceChildren(...entries.map((entry) => this.renderRow(entry, canWrite, hostname)));
  }

  private renderRow(entry: FileEntry, canWrite: boolean, hostname: string): HTMLTableRowElement {
    const row = el('tr', { className: 'files-row' });
    const activatable = entry.kind === 'dir' || entry.kind === 'file';
    const activate = (): void => {
      this.selectRow(row);
      if (entry.kind === 'dir') void this.navigate(entry.path);
      else void this.openFileEditor(entry.path, canWrite);
    };
    if (activatable) {
      row.classList.add(entry.kind === 'dir' ? 'files-row-dir' : 'files-row-file');
      row.tabIndex = 0;
      row.addEventListener('click', activate);
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      });
    }

    const actionsCell = el('td', { className: 'files-actions' });
    if (entry.kind === 'file') {
      const editBtn = el('button', {
        type: 'button',
        className: 'btn small',
        text: canWrite ? 'Edit' : 'View',
        title: `${canWrite ? 'Edit' : 'View'} ${entry.name}`,
        on: {
          click: (e) => {
            e.stopPropagation();
            void this.openFileEditor(entry.path, canWrite);
          },
        },
      });
      const dlLink = el('a', {
        className: 'btn small',
        href: downloadFileUrl(hostname, entry.path),
        download: entry.name,
        text: 'Download',
        title: `Download ${entry.name}`,
      });
      dlLink.addEventListener('click', (e) => e.stopPropagation());
      actionsCell.append(editBtn, dlLink);
    }

    row.append(
      el(
        'td',
        { className: 'files-name-cell' },
        el(
          'span',
          { className: 'files-name' },
          makeIcon(kindIcon(entry.kind), `files-icon files-icon-${entry.kind}`),
          el('span', { className: 'files-entry-name', text: entry.name, title: entry.path }),
        ),
      ),
      el('td', { className: 'files-kind', text: entry.kind }),
      el('td', { className: 'files-num', text: entry.kind === 'dir' ? '—' : formatBytes(entry.size) }),
      el('td', {
        className: 'files-num',
        text: formatTimestamp(entry.mtimeMs),
        title: new Date(entry.mtimeMs).toLocaleString(),
      }),
      actionsCell,
    );
    return row;
  }

  private selectRow(row: HTMLTableRowElement): void {
    this.selectedRow?.classList.remove('files-row-selected');
    this.selectedRow = row;
    row.classList.add('files-row-selected');
  }

  private async openFileEditor(remotePath: string, editable: boolean): Promise<void> {
    if (!this.device) return;
    const targetHostname = this.device.hostname;
    const selectionSeq = this.deviceSelectionSeq;
    try {
      const file = await readFile(targetHostname, remotePath);
      if (this.device?.hostname !== targetHostname || selectionSeq !== this.deviceSelectionSeq) {
        return;
      }
      if (file.encoding === 'base64') {
        this.onError(`"${remotePath}" appears to be binary; use Download instead of the text editor`);
        return;
      }
      this.openModal(file.path, file.content, editable);
    } catch (err) {
      if (this.device?.hostname !== targetHostname || selectionSeq !== this.deviceSelectionSeq) {
        return;
      }
      this.onError(err instanceof Error ? err.message : 'Failed to read file');
    }
  }

  private openModal(remotePath: string, content: string, editable: boolean): void {
    this.modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.modalTitle.textContent = editable ? 'Edit file' : 'View file';
    this.modalPathInput.value = remotePath;
    this.modalPathInput.readOnly = !editable;
    this.modalTextarea.value = content;
    this.modalTextarea.readOnly = !editable;
    this.modalSaveBtn.disabled = !editable;
    this.modalBackdrop.classList.remove('hidden');
    if (editable) this.modalTextarea.focus();
    else this.modalPathInput.focus();
  }

  private closeModal(): void {
    if (this.modalBackdrop.classList.contains('hidden')) return;
    this.modalBackdrop.classList.add('hidden');
    this.modalReturnFocus?.focus();
    this.modalReturnFocus = null;
  }

  private async saveModal(): Promise<void> {
    if (!this.device || this.modalSaveBtn.disabled) return;
    const target = this.modalPathInput.value.trim();
    if (!target) return;
    this.modalSaveBtn.disabled = true;
    try {
      await writeFile(this.device.hostname, target, this.modalTextarea.value);
      this.closeModal();
      await this.navigate(this.currentPath);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to save file');
      this.modalSaveBtn.disabled = false;
    }
  }

  private async handleUpload(): Promise<void> {
    if (!this.device || this.uploading) return;
    const file = this.uploadInput.files?.[0];
    this.uploadInput.value = '';
    if (!file) return;
    this.uploading = true;
    this.syncControls();
    try {
      const bytes = await file.arrayBuffer();
      await uploadFile(this.device.hostname, joinPosixPath(this.currentPath, file.name), bytes);
      await this.navigate(this.currentPath);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      this.uploading = false;
      this.syncControls();
    }
  }
}
