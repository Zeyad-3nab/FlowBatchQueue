/**
 * FakeFlowPicker: a happy-dom model of Flow's "Add ingredients" asset picker and the attached-image chips, as observed live on
 * 2026-12-02 (flow.google.com project page, Flow Agent panel layout):
 *  - the "+" button `button[aria-label="Add ingredients to the prompt box"]` opens `flow-add-menu-popover-content` with category
 *    tabs (`[role=tab]`, aria-selected), `input[aria-label="Search assets"]`, and a virtualised `[role=listbox]` of
 *    `button.asset-item[role=option]` (`.asset-title`, `.type-subtitle`, thumbnail `img`), newest first;
 *  - the picker remembers its category and search text between openings;
 *  - "Upload media" appends `input[type=file]` to <body> (accept list, multiple) and would open the file dialog; a file given to
 *    it is uploaded and listed under its FILE NAME as title within ~1 s (live: "fbq-test-herodotus.png / Image");
 *  - clicking an item attaches it as `flow-ingredient-chip > button[aria-label="Ingredient"] > img.chip-image` (same src as the
 *    thumbnail) and closes the picker; clicking a chip removes it; Escape on the page closes the picker.
 * The project's results are assets too (their thumbnail src is the result tile's src).
 */
export interface FakeAsset { title: string; src: string; type?: 'Image' | 'Character' | 'Video' }

const ITEM_H = 48;

export class FakeFlowPicker {
  /** Uploaded / renamed assets, newest first (results are added from the page by `results`). */
  assets: FakeAsset[] = [];
  /** Remembered between openings, like Flow. */
  tab = 'All';
  query = '';
  /** Items rendered at once (virtual scrolling). */
  pageSize = 6;
  /** Observations */
  opens = 0;
  itemClicks = 0;
  /** Flow ignores the click (to test a chip that never appears). */
  ignoreItemClicks = false;
  /** Flow does not react to the "+" button this many more times (to test a picker that does not open); Infinity = never. */
  ignorePlus = 0;
  /** Presses of the "+" button, whether Flow reacted or not. */
  plusClicks = 0;
  /** Uploads: files Flow received, and a message Flow shows instead of taking the next upload. */
  uploads: { name: string; type: string; size: number }[] = [];
  rejectUpload: string | undefined;
  /** "Upload media" presses (each one makes a new file input). */
  uploadPresses = 0;
  private scroll = 0;

  constructor(private readonly doc: Document, private readonly results: () => FakeAsset[] = () => []) {}

  /** Call after the prompt box was rendered: wires the "+" button, the chip bar and Escape. */
  install(): void {
    this.plus.addEventListener('click', () => {
      this.plusClicks++;
      if (this.isOpen) { this.close(); return; }
      if (this.ignorePlus > 0) { this.ignorePlus--; return; }
      this.open();
    });
    this.doc.body.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Escape') this.close(); });
  }

  get plus(): HTMLButtonElement { return this.doc.querySelector<HTMLButtonElement>('button[aria-label="Add ingredients to the prompt box"]')!; }
  get bar(): Element { return this.doc.querySelector('flow-ingredient-bar')!; }
  get isOpen(): boolean { return !!this.doc.querySelector('flow-add-menu-popover-content'); }
  /** Image URLs of the attached chips. */
  get chips(): string[] { return [...this.bar.querySelectorAll('img.chip-image')].map(i => i.getAttribute('src') ?? ''); }

  /** The user attaches an image by hand (an image the extension did not add). */
  attachByHand(src: string): void { this.addChip(src); }
  clearChips(): void { this.bar.innerHTML = ''; }

  private all(): FakeAsset[] { return [...this.assets, ...this.results()]; }

  private visible(): FakeAsset[] {
    const q = this.query.trim().toLowerCase();
    return this.all()
      .filter(a => this.tab === 'All' || (this.tab === 'Images' && (a.type ?? 'Image') === 'Image') || (this.tab === 'Characters' && a.type === 'Character'))
      .filter(a => !q || a.title.toLowerCase().includes(q));
  }

  open(): void {
    this.opens++;
    this.scroll = 0;
    const pop = this.doc.createElement('flow-add-menu-popover-content');
    const tabs = ['All', 'Images', 'Videos', 'Characters', 'Uploads'].map(t =>
      `<mat-list-item role="tab" aria-selected="${t === this.tab}"><mat-icon>x</mat-icon>${t}</mat-list-item>`).join('');
    pop.innerHTML = `<div class="panels-layout"><div class="side">${tabs}<div class="sidebar-footer"><button class="sidebar-upload-btn"><mat-icon>upload</mat-icon><span class="upload-text">Upload media</span></button></div></div>
      <div class="main"><input class="search-input" aria-label="Search assets" placeholder="Search assets">
      <div role="listbox" aria-label="Asset list"></div></div></div>`;
    this.doc.body.append(pop);
    const inp = pop.querySelector<HTMLInputElement>('input')!;
    inp.value = this.query;
    inp.addEventListener('input', () => { this.query = inp.value; this.scroll = 0; this.render(); });
    for (const t of pop.querySelectorAll('[role="tab"]')) {
      t.addEventListener('click', () => {
        this.tab = (t.textContent ?? '').replace(/^x/, '');
        for (const o of pop.querySelectorAll('[role="tab"]')) o.setAttribute('aria-selected', String(o === t));
        this.scroll = 0;
        this.render();
      });
    }
    pop.querySelector('.sidebar-upload-btn')!.addEventListener('click', () => this.pressUpload());
    const list = pop.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => this.pageSize * ITEM_H });
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      get: () => this.scroll,
      set: (v: number) => { this.scroll = Math.max(0, Math.min(v, Math.max(0, (this.visible().length - this.pageSize) * ITEM_H))); this.render(); },
    });
    this.render();
  }

  /** Flow's "Upload media": a new file input in <body>; whatever file it gets is uploaded (or refused with a message). */
  private pressUpload(): void {
    this.uploadPresses++;
    const input = this.doc.createElement('input');
    input.type = 'file'; input.multiple = true;
    input.accept = '.png,.jpg,.jpeg,.webp,.gif,.heif,.heic,.mp4,.m4v,.mov,.3gp,.avi';
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = (input as HTMLInputElement & { fbqFiles?: File[] }).fbqFiles ?? [...(input.files ?? [])];
      for (const f of files) {
        if (this.rejectUpload) {
          const t = this.doc.createElement('mat-snack-bar-container'); t.textContent = this.rejectUpload; this.doc.body.append(t);
          this.rejectUpload = undefined;
          continue;
        }
        this.uploads.push({ name: f.name, type: f.type, size: f.size });
        this.assets.unshift({ title: f.name, src: `https://flow.google.com/asb/upload-${this.uploads.length}`, type: 'Image' });
      }
      this.render();
    });
    this.doc.body.append(input);
  }

  close(): void { this.doc.querySelector('flow-add-menu-popover-content')?.remove(); }

  private render(): void {
    const list = this.doc.querySelector('flow-add-menu-popover-content [role="listbox"]');
    if (!list) return;
    const first = Math.floor(this.scroll / ITEM_H);
    const shown = this.visible().slice(first, first + this.pageSize);
    list.innerHTML = shown.length ? '' : '<div class="empty">No assets found.</div>';
    for (const a of shown) {
      const b = this.doc.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'option'); b.className = 'asset-item'; b.setAttribute('aria-selected', 'false');
      b.innerHTML = `<flow-add-menu-asset-item><div class="asset-thumbnail"><img class="asset-thumbnail-image" alt="" src="${a.src}"></div>`
        + `<div class="asset-text"><span class="asset-title">${a.title}</span><span class="type-subtitle">${a.type ?? 'Image'}</span></div></flow-add-menu-asset-item>`;
      b.addEventListener('click', () => {
        this.itemClicks++;
        if (this.ignoreItemClicks) return;
        this.addChip(a.src);
        this.close();
      });
      list.append(b);
    }
  }

  private addChip(src: string): void {
    const chip = this.doc.createElement('flow-ingredient-chip');
    chip.className = 'reference-ingredient-chip';
    chip.innerHTML = `<flow-image-ingredient-chip><button class="chip-container" aria-label="Ingredient"><div class="chip-image-wrapper">`
      + `<img alt="Ingredient image" class="chip-image" src="${src}"></div><div class="hover-icon-overlay"><mat-icon>cancel</mat-icon></div></button></flow-image-ingredient-chip>`;
    chip.querySelector('button')!.addEventListener('click', () => chip.remove());
    this.bar.append(chip);
  }
}

/** Markup that goes into the prompt box for the picker: the chip bar and the "+" button. */
export const PICKER_BOX_HTML = '<flow-ingredient-bar class="prompt-ingredient-bar"></flow-ingredient-bar><button aria-label="Add ingredients to the prompt box">add</button>';
