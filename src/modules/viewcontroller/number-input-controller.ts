import DOM from '../domutils';

export class NumberInputController {
  elValueDown: HTMLElement | null = null;
  elValueUp: HTMLElement | null = null;
  elValueBtnAttachedInput: HTMLInputElement | null = null;
  timeoutValueRepeatDelay: ReturnType<typeof setTimeout> | null = null;
  intervalValueRepeat: ReturnType<typeof setInterval> | null = null;
  valueRepeatIncrement = 0;
  onAttach: (() => void) | null = null;
  onDetach: (() => void) | null = null;

  constructor() {
    this.elValueUp = DOM.get('#valueUp') as HTMLElement;
    this.elValueDown = DOM.get('#valueDown') as HTMLElement;
    this.elValueBtnAttachedInput = null;
    this.elValueUp.addEventListener('mousedown', (ev) =>
      this.startValueChange(ev as MouseEvent, 1)
    );
    this.elValueDown.addEventListener('mousedown', (ev) =>
      this.startValueChange(ev as MouseEvent, -1)
    );
    this.elValueUp.addEventListener('mouseup', (ev) => this.endValueChange(ev as MouseEvent));
    this.elValueDown.addEventListener('mouseup', (ev) =>
      this.endValueChange(ev as MouseEvent)
    );
    this.elValueUp.addEventListener('mouseleave', (ev) => {
      this.detachValueButtons(this.elValueBtnAttachedInput!);
    });
    this.elValueDown.addEventListener('mouseleave', (ev) => {
      this.detachValueButtons(this.elValueBtnAttachedInput!);
    });
    this.watchNumberFields();
  }

  changeAttachedInputValue(v: number): void {
    if (this.elValueBtnAttachedInput) {
      let nv: number;
      if (this.elValueBtnAttachedInput.value == '') {
        nv = parseInt(this.elValueBtnAttachedInput.min);
      } else {
        nv = parseInt(this.elValueBtnAttachedInput.value) + v;
      }
      if (
        nv >= parseInt(this.elValueBtnAttachedInput.min) &&
        nv <= parseInt(this.elValueBtnAttachedInput.max)
      ) {
        this.elValueBtnAttachedInput.value = String(nv);
        this.elValueBtnAttachedInput.dispatchEvent(new CustomEvent('input'));
        // a step is a committed value, as with the arrow keys (program fields send on it);
        // it bubbles like a real one: the drum kit's fields are heard on the document
        this.elValueBtnAttachedInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      this.elValueBtnAttachedInput.focus({ preventScroll: true });
    }
  }

  startValueChange(ev: MouseEvent, v: number): void {
    ev.preventDefault();
    this.valueRepeatIncrement = v;
    if (this.timeoutValueRepeatDelay) clearTimeout(this.timeoutValueRepeatDelay);
    if (this.intervalValueRepeat) clearInterval(this.intervalValueRepeat);
    this.intervalValueRepeat = null;
    this.timeoutValueRepeatDelay = setTimeout(() => {
      this.intervalValueRepeat = setInterval(() => {
        this.changeAttachedInputValue(this.valueRepeatIncrement);
      }, 80);
    }, 400);
  }

  endValueChange(ev: MouseEvent): void {
    ev.preventDefault();
    if (this.timeoutValueRepeatDelay) clearTimeout(this.timeoutValueRepeatDelay);
    if (this.intervalValueRepeat) {
      clearInterval(this.intervalValueRepeat);
    } else {
      this.changeAttachedInputValue(this.valueRepeatIncrement);
    }
  }

  breakValueChange(ev?: MouseEvent): void {
    if (this.timeoutValueRepeatDelay) clearTimeout(this.timeoutValueRepeatDelay);
    if (this.intervalValueRepeat) clearInterval(this.intervalValueRepeat);
    this.intervalValueRepeat = null;
    this.timeoutValueRepeatDelay = null;
  }

  // Every number field gets the buttons, also ones built after start (drum kit rows,
  // the controller editor, the chords block): one hover handler for the whole page.
  private watchNumberFields(): void {
    const field = (t: EventTarget | null): HTMLInputElement | null =>
      t instanceof HTMLInputElement && t.type === 'number' ? t : null;
    document.addEventListener('mouseover', (ev) => {
      const e = field(ev.target);
      if (e && e !== this.elValueBtnAttachedInput) this.attachValueButtons(e);
    });
    document.addEventListener('mouseout', (ev) => {
      const e = field(ev.target);
      if (!e) return;
      this.breakValueChange(ev as MouseEvent);
      const to = (ev as MouseEvent).relatedTarget as HTMLElement | null;
      if (to?.classList.contains('valuebtn')) return;
      this.detachValueButtons(e);
    });
  }

  attachValueButtons(inputelement: HTMLInputElement): void {
    if (inputelement.disabled) return;
    this.elValueBtnAttachedInput = inputelement;
    this.onAttach?.();
    this.elValueUp!.style.display = this.elValueDown!.style.display = 'block';
    const valueUpRect = this.elValueUp!.getBoundingClientRect();
    const inputElementOffsets = DOM.clientOffsets(inputelement);
    this.elValueDown!.style.top = this.elValueUp!.style.top =
      window.scrollY +
      inputElementOffsets.offsetTop +
      inputElementOffsets.offsetHeight / 2 -
      valueUpRect.height / 2 +
      'px';
    this.elValueUp!.style.left =
      inputElementOffsets.offsetLeft +
      inputElementOffsets.offsetWidth -
      valueUpRect.width +
      'px';
    this.elValueDown!.style.left = inputElementOffsets.offsetLeft + 'px';
  }

  detachValueButtons(inputelement: HTMLInputElement): void {
    this.breakValueChange();
    this.onDetach?.();
    this.elValueBtnAttachedInput = null;
    this.elValueUp!.style.display = this.elValueDown!.style.display = 'none';
  }
}
