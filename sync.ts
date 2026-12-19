import { PreviewModel } from './upstream/webview/model';
import {
  caretAt,
  charAtOffset,
  clickedChar,
  glyphTextOf,
  sourceOffset,
  unitRowsAcross,
} from './upstream/src/glyphMap';
import { hitTest, spanAt, targetInFragments } from './upstream/src/sourceMap';
import type { RtexProcess } from './upstream/src/rtexProcess';
import type { Span } from './upstream/src/protocol';
import type { GlyphTextOf } from './upstream/webview/textLayer';
import type { PdfWord } from './upstream/src/messages';

export class SourceSync {
  readonly model = new PreviewModel();
  readonly documents = new Map<string, Buffer>();
  readonly cache = new Map<string, Promise<Span[]>>();
  private serial = 0;

  constructor(
    private engine: RtexProcess,
    private textOf: GlyphTextOf,
  ) {}

  set(path: string, text: string) {
    this.documents.set(path, Buffer.from(text));
    this.cache.delete(path);
    this.serial++;
  }

  private spans(path: string) {
    let pending = this.cache.get(path);
    if (!pending) {
      pending = this.engine
        .request({ cmd: 'spans', path })
        .then((r) => (r.reply === 'spans' ? r.spans : []));
      this.cache.set(path, pending);
    }
    return pending;
  }

  async forward(path: string, byte: number) {
    const serial = ++this.serial;
    const span = spanAt(await this.spans(path), byte);
    const data = this.documents.get(path);
    if (!span || !data || serial !== this.serial) return;
    const fragments = this.model.fragmentsFor(span.id);
    if (!fragments) return;
    const { start, end } = span.range;
    const { rows, pages } = unitRowsAcross(this.model, span.id);
    const gt = glyphTextOf(rows, this.textOf);
    const char = charAtOffset(
      gt,
      data.toString('utf8', start, end),
      data.toString('utf8', start, byte).length,
    );
    const caret = char && char.distance <= 40 && caretAt(gt, char);
    if (caret) return { page: pages[caret.row], x: caret.x, y: caret.y, size: caret.size };
    return targetInFragments(fragments, (byte - start) / Math.max(1, end - start));
  }

  async inverse(page: number, x: number, y: number, words?: PdfWord[]) {
    const char = clickedChar(this.model, page, x, y, words, this.textOf);
    const hit = hitTest(this.model.currentPlacements(), page, y);
    const ids = char?.parIds ?? (hit ? [hit.parId] : []);
    for (const path of this.documents.keys()) {
      const spans = await this.spans(path);
      const span = spans.find((s) => ids.includes(s.id));
      if (!span) continue;
      const { start, end } = span.range;
      const src = this.documents.get(path)!.toString('utf8', start, end);
      const exact = char && sourceOffset(char.gt, char.index, char.after, src);
      const offset = exact ?? Math.floor((hit?.fraction ?? 0) * src.length);
      return { path, byte: start + Buffer.byteLength(src.slice(0, offset)) };
    }
  }
}
