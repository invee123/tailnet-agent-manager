import type { DeviceSummary, FileEntry } from '@tailnet-console/shared';
import { downloadFileUrl, listFiles, readFile, uploadFile, writeFile } from './api.js';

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
    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';

    this.upBtn = document.createElement('button');
    this.upBtn.type = 'button';
    this.upBtn.className = 'btn';
    this.upBtn.textContent = 'Up';

    this.pathInput = document.createElement('input');
    this.pathInput.className = 'input grow';
    this.pathInput.value = '/';

    this.goBtn = document.createElement('button');
    this.goBtn.type = 'button';
    this.goBtn.className = 'btn';
    this.goBtn.textContent = 'Open';

    this.refreshBtn = document.createElement('button');
    this.refreshBtn.type = 'button';
    this.refreshBtn.className = 'btn';
    this.refreshBtn.textContent = 'Refresh';

    this.newFileBtn = document.createElement('button');
    this.newFileBtn.type = 'button';
    this.newFileBtn.className = 'btn';
    this.newFileBtn.textContent = 'New File';

    this.uploadBtn = document.createElement('button');
    this.uploadBtn.type = 'button';
    this.uploadBtn.className = 'btn primary';
    this.uploadBtn.textContent = 'Upload';

    this.uploadInput = document.createElement('input');
    this.uploadInput.type = 'file';
    this.uploadInput.className = 'hidden';

    toolbar.append(
      this.upBtn,
      this.pathInput,
      this.goBtn,
      this.refreshBtn,
      this.newFileBtn,
      this.uploadBtn,
      this.uploadInput,
    );

    const wrap = document.createElement('div');
    wrap.className = 'file-table-wrap';
    const table = document.createElement('table');
    table.className = 'file-table';
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    for (const label of ['Name', 'Kind', 'Size', 'Modified', 'Actions']) {
      const th = document.createElement('th');
      th.textContent = label;
      headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    this.tbody = document.createElement('tbody');
    table.append(thead, this.tbody);
    wrap.appendChild(table);

    // Editor modal
    this.modalBackdrop = document.createElement('div');
    this.modalBackdrop.className = 'modal-backdrop hidden';
    const modal = document.createElement('div');
    modal.className = 'modal';

    const modalHeader = document.createElement('div');
    modalHeader.className = 'toolbar';
    this.modalPathInput = document.createElement('input');
    this.modalPathInput.className = 'input grow';
    this.modalSaveBtn = document.createElement('button');
    this.modalSaveBtn.type = 'button';
    this.modalSaveBtn.className = 'btn primary';
    this.modalSaveBtn.textContent = 'Save';
    const modalCloseBtn = document.createElement('button');
    modalCloseBtn.type = 'button';
    modalCloseBtn.className = 'btn';
    modalCloseBtn.textContent = 'Close';
    modalHeader.append(this.modalPathInput, this.modalSaveBtn, modalCloseBtn);

    this.modalTextarea = document.createElement('textarea');
    this.modalTextarea.className = 'editor-textarea';
    modal.append(modalHeader, this.modalTextarea);
    this.modalBackdrop.appendChild(modal);

    container.append(toolbar, wrap, this.modalBackdrop);

    this.upBtn.addEventListener('click', () => void this.navigate(parentPosixPath(this.currentPath)));
    this.goBtn.addEventListener('click', () => void this.navigate(this.pathInput.value.trim()));
    this.refreshBtn.addEventListener('click', () => void this.navigate(this.currentPath));
    this.pathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.navigate(this.pathInput.value.trim());
    });
    this.newFileBtn.addEventListener('click', () => {
      this.openModal(joinPosixPath(this.currentPath, 'untitled.txt'), '', true);
    });
    this.uploadBtn.addEventListener('click', () => this.uploadInput.click());
    this.uploadInput.addEventListener('change', () => void this.handleUpload());
    modalCloseBtn.addEventListener('click', () => this.modalBackdrop.classList.add('hidden'));
    this.modalSaveBtn.addEventListener('click', () => void this.saveModal());
  }

  setDevice(device: DeviceSummary | null): void {
    this.device = device;
    this.modalBackdrop.classList.add('hidden');
    if (!device) {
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
      this.renderEmptyMessage(`"files-read" op is disabled for ${device.hostname}`);
      return;
    }
    void this.navigate(this.currentPath);
  }

  private renderEmptyMessage(message: string): void {
    this.tbody.replaceChildren();
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = message;
    tr.appendChild(td);
    this.tbody.appendChild(tr);
  }

  async navigate(remotePath: string): Promise<void> {
    if (!this.device || !this.device.allowedOps.includes('files-read')) return;
    try {
      const data = await listFiles(this.device.hostname, remotePath);
      this.currentPath = data.path;
      this.pathInput.value = data.path;
      this.renderEntries(data.entries);
    } catch (err) {
      this.onError(err instanceof Error ? err.message : 'Failed to list files');
    }
  }

  private renderEntries(entries: FileEntry[]): void {
    if (!this.device) return;
    if (entries.length === 0) {
      this.renderEmptyMessage('Directory is empty');
      return;
    }

    const canWrite = this.device.allowedOps.includes('files-write');
    this.tbody.replaceChildren();

    for (const entry of entries) {
      const tr = document.createElement('tr');

      const nameTd = document.createElement('td');
      if (entry.kind === 'dir') {
        const dirBtn = document.createElement('button');
        dirBtn.type = 'button';
        dirBtn.className = 'link-btn';
        dirBtn.textContent = `${entry.name}/`;
        dirBtn.addEventListener('click', () => void this.navigate(entry.path));
        nameTd.appendChild(dirBtn);
      } else {
        nameTd.textContent = entry.name;
      }

      const kindTd = document.createElement('td');
      kindTd.textContent = entry.kind;

      const sizeTd = document.createElement('td');
      sizeTd.textContent = entry.kind === 'dir' ? '—' : formatBytes(entry.size);

      const mtimeTd = document.createElement('td');
      mtimeTd.textContent = new Date(entry.mtimeMs).toLocaleString();

      const actionsTd = document.createElement('td');
      if (entry.kind === 'file') {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn small';
        editBtn.textContent = canWrite ? 'Edit' : 'View';
        editBtn.addEventListener('click', () => void this.openFileEditor(entry.path, canWrite));

        const dlLink = document.createElement('a');
        dlLink.className = 'btn small';
        dlLink.href = downloadFileUrl(this.device.hostname, entry.path);
        dlLink.download = entry.name;
        dlLink.textContent = 'Download';
        dlLink.style.marginLeft = '6px';
        dlLink.style.textDecoration = 'none';

        actionsTd.append(editBtn, dlLink);
      }

      tr.append(nameTd, kindTd, sizeTd, mtimeTd, actionsTd);
      this.tbody.appendChild(tr);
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
