import { type DeviceSummary, type FileEntry, isPathWithinRoots } from '@tailnet-console/shared';
import { downloadFileUrl, listFiles, readFile, uploadFile, writeFile } from './api.js';
import { el } from './dom.js';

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

export class FilesView {
  private device: DeviceSummary | null = null;
  private currentPath = '/';
  private deviceSelectionSeq = 0;
  private isVisible = false;
  private dirty = false;
  private listAbortController: AbortController | null = null;

  private readonly pathInput: HTMLInputElement;
  private readonly upBtn: HTMLButtonElement;
  private readonly goBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly newFileBtn: HTMLButtonElement;
  private readonly uploadBtn: HTMLButtonElement;
  private readonly uploadInput: HTMLInputElement;
  private readonly tbody: HTMLTableSectionElement;

  private readonly modalBackdrop: HTMLDivElement;
  private readonly modalPathInput: HTMLInputElement;
  private readonly modalTextarea: HTMLTextAreaElement;
  private readonly modalSaveBtn: HTMLButtonElement;

  constructor(
    container: HTMLElement,
    private readonly onError: (message: string) => void,
  ) {
    this.upBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Up',
      on: { click: () => void this.navigate(parentPosixPath(this.currentPath)) },
    });
    this.pathInput = el('input', {
      className: 'input grow',
      value: '/',
      on: {
        keydown: (e) => {
          if (e.key === 'Enter') void this.navigate(this.pathInput.value.trim());
        },
      },
    });
    this.goBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Open',
      on: { click: () => void this.navigate(this.pathInput.value.trim()) },
    });
    this.refreshBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Refresh',
      on: { click: () => void this.navigate(this.currentPath) },
    });
    this.newFileBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'New File',
      on: { click: () => this.openModal(joinPosixPath(this.currentPath, 'untitled.txt'), '', true) },
    });
    this.uploadInput = el('input', {
      type: 'file',
      className: 'hidden',
      on: { change: () => void this.handleUpload() },
    });
    this.uploadBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Upload',
      on: { click: () => this.uploadInput.click() },
    });

    const toolbar = el(
      'div',
      { className: 'toolbar' },
      this.upBtn,
      this.pathInput,
      this.goBtn,
      this.refreshBtn,
      this.newFileBtn,
      this.uploadBtn,
      this.uploadInput,
    );

    this.tbody = el('tbody');
    const wrap = el(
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
            ...['Name', 'Kind', 'Size', 'Modified', 'Actions'].map((label) =>
              el('th', { text: label }),
            ),
          ),
        ),
        this.tbody,
      ),
    );

    this.modalPathInput = el('input', { className: 'input grow' });
    this.modalSaveBtn = el('button', {
      type: 'button',
      className: 'btn primary',
      text: 'Save',
      on: { click: () => void this.saveModal() },
    });
    const modalCloseBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: 'Close',
      on: { click: () => this.modalBackdrop.classList.add('hidden') },
    });
    this.modalTextarea = el('textarea', { className: 'editor-textarea' });
    this.modalBackdrop = el(
      'div',
      { className: 'modal-backdrop hidden' },
      el(
        'div',
        { className: 'modal' },
        el('div', { className: 'toolbar' }, this.modalPathInput, this.modalSaveBtn, modalCloseBtn),
        this.modalTextarea,
      ),
    );

    container.append(toolbar, wrap, this.modalBackdrop);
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
    this.modalBackdrop.classList.add('hidden');
    if (!device) {
      this.dirty = false;
      this.upBtn.disabled = true;
      this.goBtn.disabled = true;
      this.refreshBtn.disabled = true;
      this.newFileBtn.disabled = true;
      this.uploadBtn.disabled = true;
      this.currentPath = '/';
      this.pathInput.value = '/';
      this.tbody.replaceChildren();
      return;
    }
    const canRead = device.allowedOps.includes('files-read');
    const canWrite = device.allowedOps.includes('files-write');
    this.upBtn.disabled = !canRead;
    this.goBtn.disabled = !canRead;
    this.refreshBtn.disabled = !canRead;
    this.newFileBtn.disabled = !canWrite;
    this.uploadBtn.disabled = !canWrite;

    this.currentPath = device.allowedRoots[0] ?? '/';
    this.pathInput.value = this.currentPath;

    if (!canRead) {
      this.dirty = false;
      this.renderEmptyMessage(`"files-read" op is disabled for ${device.hostname}`);
      return;
    }
    if (this.isVisible) {
      this.dirty = false;
      void this.navigate(this.currentPath);
    } else {
      this.dirty = true;
      this.tbody.replaceChildren();
    }
  }

  updateDevice(device: DeviceSummary): void {
    if (this.device?.hostname !== device.hostname) return;
    const prevCanRead = this.device.allowedOps.includes('files-read');
    this.device = device;
    const canRead = device.allowedOps.includes('files-read');
    const canWrite = device.allowedOps.includes('files-write');
    this.upBtn.disabled = !canRead;
    this.goBtn.disabled = !canRead;
    this.refreshBtn.disabled = !canRead;
    this.newFileBtn.disabled = !canWrite;
    this.uploadBtn.disabled = !canWrite;

    if (!canRead) {
      this.dirty = false;
      this.renderEmptyMessage(`"files-read" op is disabled for ${device.hostname}`);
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
      this.dirty = true;
    } else if (!prevCanRead) {
      this.dirty = true;
    }

    if (this.isVisible && this.dirty) {
      this.dirty = false;
      void this.navigate(this.currentPath);
    }
  }

  private renderEmptyMessage(message: string): void {
    this.tbody.replaceChildren(el('tr', null, el('td', { colSpan: 5, text: message })));
  }

  async navigate(remotePath: string): Promise<void> {
    if (!this.device || !this.device.allowedOps.includes('files-read')) return;
    const targetHostname = this.device.hostname;
    const selectionSeq = this.deviceSelectionSeq;
    this.listAbortController?.abort();
    const controller = new AbortController();
    this.listAbortController = controller;
    try {
      const data = await listFiles(targetHostname, remotePath, controller.signal);
      if (
        controller.signal.aborted ||
        this.device?.hostname !== targetHostname ||
        selectionSeq !== this.deviceSelectionSeq
      ) {
        return;
      }
      this.dirty = false;
      this.currentPath = data.path;
      this.pathInput.value = data.path;
      this.renderEntries(data.entries);
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        this.device?.hostname !== targetHostname ||
        selectionSeq !== this.deviceSelectionSeq
      ) {
        return;
      }
      this.onError(err instanceof Error ? err.message : 'Failed to list files');
    } finally {
      if (this.listAbortController === controller) {
        this.listAbortController = null;
      }
    }
  }

  private renderEntries(entries: FileEntry[]): void {
    if (!this.device) return;
    if (entries.length === 0) {
      this.renderEmptyMessage('Directory is empty');
      return;
    }

    const canWrite = this.device.allowedOps.includes('files-write');
    const hostname = this.device.hostname;
    this.tbody.replaceChildren();

    for (const entry of entries) {
      const nameCell =
        entry.kind === 'dir'
          ? el(
              'td',
              null,
              el('button', {
                type: 'button',
                className: 'link-btn',
                text: `${entry.name}/`,
                on: { click: () => void this.navigate(entry.path) },
              }),
            )
          : el('td', { text: entry.name });

      const actionsCell = el('td');
      if (entry.kind === 'file') {
        const dlLink = el('a', {
          className: 'btn small',
          href: downloadFileUrl(hostname, entry.path),
          download: entry.name,
          text: 'Download',
        });
        dlLink.style.marginLeft = '6px';
        dlLink.style.textDecoration = 'none';

        actionsCell.append(
          el('button', {
            type: 'button',
            className: 'btn small',
            text: canWrite ? 'Edit' : 'View',
            on: { click: () => void this.openFileEditor(entry.path, canWrite) },
          }),
          dlLink,
        );
      }

      this.tbody.append(
        el(
          'tr',
          null,
          nameCell,
          el('td', { text: entry.kind }),
          el('td', { text: entry.kind === 'dir' ? '—' : formatBytes(entry.size) }),
          el('td', { text: new Date(entry.mtimeMs).toLocaleString() }),
          actionsCell,
        ),
      );
    }
  }

  private async openFileEditor(remotePath: string, editable: boolean): Promise<void> {
    if (!this.device) return;
    try {
      const file = await readFile(this.device.hostname, remotePath);
      if (file.encoding === 'base64') {
        this.onError(`"${remotePath}" appears to be binary; use Download instead of the text editor`);
        return;
      }
      this.openModal(file.path, file.content, editable);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to read file');
    }
  }

  private openModal(remotePath: string, content: string, editable: boolean): void {
    this.modalPathInput.value = remotePath;
    this.modalPathInput.readOnly = !editable;
    this.modalTextarea.value = content;
    this.modalTextarea.readOnly = !editable;
    this.modalSaveBtn.disabled = !editable;
    this.modalBackdrop.classList.remove('hidden');
  }

  private async saveModal(): Promise<void> {
    if (!this.device) return;
    const target = this.modalPathInput.value.trim();
    if (!target) return;
    try {
      await writeFile(this.device.hostname, target, this.modalTextarea.value);
      this.modalBackdrop.classList.add('hidden');
      await this.navigate(this.currentPath);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to save file');
    }
  }

  private async handleUpload(): Promise<void> {
    if (!this.device) return;
    const file = this.uploadInput.files?.[0];
    this.uploadInput.value = '';
    if (!file) return;
    const targetPath = joinPosixPath(this.currentPath, file.name);
    try {
      const bytes = await file.arrayBuffer();
      await uploadFile(this.device.hostname, targetPath, bytes);
      await this.navigate(this.currentPath);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Upload failed');
    }
  }
}
