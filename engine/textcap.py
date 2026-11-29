"""PDF листа с настоящим текстом: подписи и надписи можно править в редакторе (Acrobat, Inkscape, Illustrator).

Листы рисует Pillow — в картинке текст становится пикселями. Здесь лист рисуется ещё раз, но текст в картинку не попадает:
каждый вызов «нарисуй текст» записывается (строка, шрифт, цвет, место, поворот), а потом ложится в PDF текстом поверх карты.

Текст рисуется не только прямо на листе: подписи на карте — на увеличенном вдвое слое, подписи профиля — на маленьких
блоках, которые потом поворачиваются и вклеиваются. Поэтому вместе с текстом запоминается, на какой картинке он нарисован,
а места, где одна картинка попадает на другую, сообщают об этом через link(). В конце цепочка сводится к координатам листа.
"""
import io, math, os
from PIL import Image, ImageDraw

DPI = 300
_cap = None
_orig_text = None


class _Cap:
    def __init__(self): self.recs = []; self.links = {}; self.keep = {}


def active(): return _cap is not None

def start():
    """Начать запись: с этого момента текст в картинки не рисуется, а запоминается."""
    global _cap, _orig_text
    if _orig_text is None:
        _orig_text = ImageDraw.ImageDraw.text
        ImageDraw.ImageDraw.text = _text
    _cap = _Cap()

def stop():
    global _cap
    c = _cap; _cap = None
    return c

def base(font, text, anchor='la'):
    """Сдвиг от точки привязки Pillow (anchor) к началу базовой линии — так текст ставится в PDF."""
    a = font.getbbox(text, anchor=anchor); l = font.getbbox(text, anchor='ls')
    return a[0] - l[0], a[1] - l[1]

def add(img, x, y, text, font, fill, angle=0.0, stroke=0, stroke_fill=None):
    """Текст с началом базовой линии в (x, y) на картинке img; angle — поворот против часовой стрелки, градусы."""
    _cap.keep[id(img)] = img
    _cap.recs.append(dict(s=id(img), x=float(x), y=float(y), t=text, f=font, fill=fill, a=float(angle), sw=stroke, sf=stroke_fill))

def link(child, parent, scale=1.0, dx=0.0, dy=0.0, rot90=False):
    """Картинка child попала на parent: (если rot90 — сначала повёрнута на 90° против часовой,) уменьшена в scale раз
    и поставлена левым верхним углом в (dx, dy)."""
    if _cap is None: return
    _cap.keep[id(child)] = child; _cap.keep[id(parent)] = parent
    _cap.links[id(child)] = (id(parent), float(scale), float(dx), float(dy), bool(rot90), child.size)

def _text(self, xy, text, fill=None, font=None, anchor=None, *a, **kw):
    c = _cap; im = getattr(self, '_image', None)
    if (c is None or im is None or font is None or not isinstance(text, str) or not text.strip() or '\n' in text
            or not getattr(font, 'path', None) or a):
        return _orig_text(self, xy, text, fill, font, anchor, *a, **kw)
    ox, oy = base(font, text, anchor or 'la')
    add(im, xy[0] + ox, xy[1] + oy, text, font, fill, 0.0, kw.get('stroke_width') or 0, kw.get('stroke_fill'))

def _resolved(cap):
    """Записи в координатах листа. Лист — самая большая картинка, до которой дошли цепочки; текст с блоков, которые
    никуда не вклеены (примерка раскладки профиля), отбрасывается."""
    out = []
    for r in cap.recs:
        x, y, a, k, s, n = r['x'], r['y'], r['a'], 1.0, r['s'], 0
        while s in cap.links and n < 10:
            p, sc, dx, dy, rot, (w, h) = cap.links[s]
            if rot: x, y, a = y, w - x, a + 90.0          # ROTATE_90: точка (x, y) переходит в (y, w − x)
            x = x * sc + dx; y = y * sc + dy; k *= sc; s = p; n += 1
        out.append(dict(r, x=x, y=y, a=a, k=k, root=s))
    if not out: return []
    area = lambda i: cap.keep[i].size[0] * cap.keep[i].size[1] if i in cap.keep else 0
    page = max({r['root'] for r in out}, key=area)
    return [r for r in out if r['root'] == page]

def bottom(img):
    """Нижний край текста, нарисованного на этой картинке (в её пикселях), — чтобы лист без текста обрезался так же, как с ним."""
    if _cap is None: return 0
    ys = [r['y'] + 0.32 * r['f'].size * r['k'] for r in _resolved(_cap) if r['root'] == id(img)]
    return int(max(ys)) + 1 if ys else 0

def hits(x0, y0, x1, y1):
    """Есть ли записанный текст в этом прямоугольнике листа (угол под логотип занят подписью)."""
    if _cap is None: return False
    for r in _resolved(_cap):
        if r['a']: continue
        w = r['f'].getlength(r['t']) * r['k']; h = r['f'].size * r['k']
        if r['x'] < x1 and r['x'] + w > x0 and r['y'] - h < y1 and r['y'] + 0.3 * h > y0: return True
    return False

def _rgb(c, default=(255, 255, 255)):
    if c is None: c = default
    if isinstance(c, (int, float)): c = (c, c, c)
    c = tuple(c)
    return c[0] / 255.0, c[1] / 255.0, c[2] / 255.0, (c[3] / 255.0 if len(c) > 3 else 1.0)

def to_pdf(png, cap, out, title=''):
    """Карта без надписей (png) + записанный текст → PDF. Страница — ровно в размер листа, масштаб 100 %."""
    from reportlab.pdfgen import canvas
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.lib.utils import ImageReader
    Image.MAX_IMAGE_PIXELS = None
    im = Image.open(png).convert('RGB'); W, H = im.size; k = 72.0 / DPI
    c = canvas.Canvas(out, pagesize=(W * k, H * k)); c.setTitle(title); c.setAuthor(''); c.setCreator('Нитка')
    buf = io.BytesIO(); im.save(buf, 'JPEG', quality=91, subsampling=0, optimize=True); buf.seek(0)
    c.drawImage(ImageReader(buf), 0, 0, W * k, H * k)
    known = set(pdfmetrics.getRegisteredFontNames()); n = 0
    for r in _resolved(cap):
        f = r['f']; name = os.path.splitext(os.path.basename(f.path))[0]
        if name not in known: pdfmetrics.registerFont(TTFont(name, f.path)); known.add(name)
        size = f.size * r['k'] * k
        if size < 1.5 or not (-50 <= r['x'] <= W + 50 and -50 <= r['y'] <= H + 50): continue
        x, y = r['x'] * k, (H - r['y']) * k
        c.saveState()
        if abs(r['a']) > 1e-6: c.translate(x, y); c.rotate(r['a']); x = y = 0.0
        if r['sw'] and r['sf'] is not None:          # белая кайма подписи — тем же текстом, обводкой, под буквами
            sr, sg, sb, sa = _rgb(r['sf'])
            c.setStrokeColorRGB(sr, sg, sb); c.setLineWidth(2.0 * r['sw'] * r['k'] * k); c.setLineJoin(1); c.setLineCap(1)
            t = c.beginText(x, y); t.setFont(name, size); t.setTextRenderMode(1); t.textOut(r['t']); t.setTextRenderMode(0); c.drawText(t)      # режим обводки возвращаем сразу: он переживает конец текста
        fr, fg, fb, fa = _rgb(r['fill'])
        c.setFillColorRGB(fr, fg, fb)
        if fa < 0.999: c.setFillAlpha(fa)
        t = c.beginText(x, y); t.setFont(name, size); t.textOut(r['t']); c.drawText(t)
        c.restoreState(); n += 1
    c.showPage(); c.save()
    return n
