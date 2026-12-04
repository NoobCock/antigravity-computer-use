using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
#if AGCU_WIN_OCR
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;
#endif

namespace Axon
{
    // In-process WinRT OCR for blind custom-drawn menus/DAWs/VSTs (FL Studio, Qt, JUCE, etc.).
    // Runs on raw 1:1 screen bitmaps BEFORE 1400px JPEG downscale, because 4px JPEG mush can't read shit.
    internal static class ScreenOcr
    {
        static readonly Regex CjkGap = new Regex(@"([\u3400-\u9fff])\s+([\u3400-\u9fff])", RegexOptions.Compiled);
        static readonly Regex TailChord = new Regex(@"(?:\s{2,}|\t)(?:(?:Shift|Ctrl|Alt|Cmd|Win)\s*\+\s*)+(?:[A-Za-z0-9]+|F\d+|Ins|Del|Up|Down|Left|Right)$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

        internal sealed class SpanHit
        {
            internal string Text = "";
            internal double X = 0, Y = 0, W = 0, H = 0;
            internal int Score = 0;
        }

        internal static string Normalize(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string s = raw.Trim();
            for (int i = 0; i < 3; i++)
            {
                string next = CjkGap.Replace(s, "$1$2");
                if (next == s) break;
                s = next;
            }
            return Regex.Replace(s, @"\s+", " ").Trim();
        }

        internal static string CleanLabel(string raw)
        {
            string s = Normalize(raw);
            if (s.Length == 0) return "";
            s = TailChord.Replace(s, "").Trim();
            if (s.StartsWith("&") && s.Length > 1) s = s.Substring(1);
            while (s.EndsWith("...") || s.EndsWith("…") || s.EndsWith("..") || s.EndsWith("▸") || s.EndsWith("►"))
                s = s.Substring(0, s.Length - (s.EndsWith("...") ? 3 : (s.EndsWith("..") ? 2 : 1))).TrimEnd();
            return s;
        }

        static bool HasCjk(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            for (int i = 0; i < s.Length; i++) if (s[i] >= '\u3400' && s[i] <= '\u9fff') return true;
            return false;
        }

#if AGCU_WIN_OCR
        static readonly object _gate = new object();
        static bool _probed;
        static OcrEngine _en, _zh, _def;

        static void EnsureEngines()
        {
            if (_probed) return;
            lock (_gate)
            {
                if (_probed) return;
                try { _def = OcrEngine.TryCreateFromUserProfileLanguages(); } catch { }
                try
                {
                    foreach (Language l in OcrEngine.AvailableRecognizerLanguages)
                    {
                        string tag = l.LanguageTag ?? "";
                        if (_en == null && tag.StartsWith("en", StringComparison.OrdinalIgnoreCase)) _en = OcrEngine.TryCreateFromLanguage(l);
                        if (_zh == null && tag.StartsWith("zh", StringComparison.OrdinalIgnoreCase)) _zh = OcrEngine.TryCreateFromLanguage(l);
                    }
                }
                catch { }
                if (_def == null) _def = _en ?? _zh;
                _probed = true;
            }
        }

        internal static bool Available
        {
            get { EnsureEngines(); return _def != null || _en != null || _zh != null; }
        }

        static T AwaitWinRt<T>(IAsyncOperation<T> op, int timeoutMs)
        {
            using (ManualResetEventSlim ev = new ManualResetEventSlim(false))
            {
                op.Completed = delegate { try { ev.Set(); } catch { } };
                if (op.Status == AsyncStatus.Started && !ev.Wait(timeoutMs))
                {
                    try { op.Cancel(); } catch { }
                    throw new TimeoutException("WinRT OCR timed out");
                }
                return op.GetResults();
            }
        }

        static OcrEngine PickEngine(string hint, bool preferZh)
        {
            EnsureEngines();
            if ((preferZh || HasCjk(hint)) && _zh != null) return _zh;
            if (!string.IsNullOrEmpty(hint) && !HasCjk(hint) && _en != null) return _en;
            return _def ?? _en ?? _zh;
        }

        static Bitmap PrepareSurface(Bitmap src, bool invert, out double scaleUsed)
        {
            int maxDim = Math.Max(src.Width, src.Height);
            // Dark-theme small fonts (10-12px gray-on-charcoal in DAWs/3D tools) read far cleaner at 2x inverted.
            scaleUsed = invert
                ? (maxDim <= 1920 ? 2.0 : (maxDim > 3840 ? 3840.0 / maxDim : 1.0))
                : (maxDim <= 1800 ? 1.5 : (maxDim > 3840 ? 3840.0 / maxDim : 1.0));
            int w = Math.Max(8, Math.Min(4000, (int)Math.Round(src.Width * scaleUsed)));
            int h = Math.Max(8, Math.Min(4000, (int)Math.Round(src.Height * scaleUsed)));
            scaleUsed = w / (double)src.Width;
            Bitmap dst = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, 0, 0, w, h);
            }
            if (invert)
            {
                BitmapData bd = dst.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
                try
                {
                    byte[] buf = new byte[w * h * 4];
                    Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
                    for (int i = 0; i < buf.Length; i += 4)
                    {
                        buf[i] = (byte)(255 - buf[i]);
                        buf[i + 1] = (byte)(255 - buf[i + 1]);
                        buf[i + 2] = (byte)(255 - buf[i + 2]);
                        buf[i + 3] = 255;
                    }
                    Marshal.Copy(buf, 0, bd.Scan0, buf.Length);
                }
                finally { dst.UnlockBits(bd); }
            }
            return dst;
        }

        static bool IsDarkSurface(Bitmap bmp)
        {
            try
            {
                int sx = Math.Max(1, bmp.Width / 12), sy = Math.Max(1, bmp.Height / 12);
                long sum = 0; int n = 0;
                for (int y = sy / 2; y < bmp.Height; y += sy)
                    for (int x = sx / 2; x < bmp.Width; x += sx)
                    {
                        Color c = bmp.GetPixel(x, y);
                        sum += (c.R * 3 + c.G * 6 + c.B) / 10;
                        n++;
                    }
                return n > 0 && (sum / n) < 92;
            }
            catch { return false; }
        }

        static OcrResult RecognizeBitmap(OcrEngine eng, Bitmap bmp)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Bmp);
                byte[] raw = ms.ToArray();
                using (InMemoryRandomAccessStream ras = new InMemoryRandomAccessStream())
                {
                    using (DataWriter dw = new DataWriter(ras))
                    {
                        dw.WriteBytes(raw);
                        AwaitWinRt(dw.StoreAsync(), 2500);
                        dw.DetachStream();
                    }
                    ras.Seek(0);
                    BitmapDecoder dec = AwaitWinRt(BitmapDecoder.CreateAsync(ras), 2500);
                    using (SoftwareBitmap sb = AwaitWinRt(dec.GetSoftwareBitmapAsync(), 2500))
                    {
                        return AwaitWinRt(eng.RecognizeAsync(sb), 3500);
                    }
                }
            }
        }

        internal static List<Dictionary<string, object>> ScanLines(Bitmap full, Rectangle screenRegion, double imgScaleX, double imgScaleY)
        {
            List<Dictionary<string, object>> items = new List<Dictionary<string, object>>();
            if (!Available || full == null || full.Width < 4 || full.Height < 4) return items;
            try
            {
                OcrEngine eng = PickEngine(null, false);
                if (eng == null) return items;
                double ocrScale;
                OcrResult res;
                using (Bitmap surf = PrepareSurface(full, false, out ocrScale))
                    res = RecognizeBitmap(eng, surf);
                bool dark = IsDarkSurface(full);
                if ((res == null || res.Lines.Count == 0 || (dark && res.Lines.Count < 14)) && full.Width * full.Height <= 4096 * 2400)
                {
                    double invScale;
                    OcrResult invRes;
                    using (Bitmap inv = PrepareSurface(full, true, out invScale))
                        invRes = RecognizeBitmap(eng, inv);
                    if (invRes != null && (res == null || invRes.Lines.Count > res.Lines.Count))
                    {
                        res = invRes;
                        ocrScale = invScale;
                    }
                }
                if (res == null) return items;
                foreach (OcrLine line in res.Lines)
                {
                    if (items.Count >= 90) break;
                    string txt = Normalize(line.Text);
                    if (txt.Length == 0 || line.Words.Count == 0) continue;
                    double lx = 1e9, ly = 1e9, rx = 0, ry = 0;
                    foreach (OcrWord wd in line.Words)
                    {
                        Rect b = wd.BoundingRect;
                        if (b.X < lx) lx = b.X;
                        if (b.Y < ly) ly = b.Y;
                        if (b.X + b.Width > rx) rx = b.X + b.Width;
                        if (b.Y + b.Height > ry) ry = b.Y + b.Height;
                    }
                    if (rx <= lx || ry <= ly) continue;
                    double px = lx / ocrScale, py = ly / ocrScale, pw = (rx - lx) / ocrScale, ph = (ry - ly) / ocrScale;
                    Dictionary<string, object> d = new Dictionary<string, object>();
                    d["text"] = txt;
                    d["x"] = (int)Math.Round((px + pw * 0.5) * imgScaleX);
                    d["y"] = (int)Math.Round((py + ph * 0.5) * imgScaleY);
                    d["w"] = Math.Max(1, (int)Math.Round(pw * imgScaleX));
                    d["h"] = Math.Max(1, (int)Math.Round(ph * imgScaleY));
                    d["sx"] = screenRegion.X + (int)Math.Round(px + pw * 0.5);
                    d["sy"] = screenRegion.Y + (int)Math.Round(py + ph * 0.5);
                    items.Add(d);
                }
            }
            catch { }
            return items;
        }

        static int ScoreCandidate(string candRaw, string qNorm, string qClean)
        {
            string cNorm = Normalize(candRaw);
            string cClean = CleanLabel(candRaw);
            if (cClean.Length == 0) return 0;
            if (string.Equals(cNorm, qNorm, StringComparison.OrdinalIgnoreCase)) return 100;
            if (string.Equals(cClean, qClean, StringComparison.OrdinalIgnoreCase)) return 96;
            if (cClean.StartsWith(qClean + " ", StringComparison.OrdinalIgnoreCase) ||
                cClean.StartsWith(qClean + "(", StringComparison.OrdinalIgnoreCase) ||
                cClean.StartsWith(qClean + "（", StringComparison.OrdinalIgnoreCase)) return 86;
            if (qClean.Length >= 3 && cClean.StartsWith(qClean, StringComparison.OrdinalIgnoreCase)) return 78;
            if (qClean.Length >= 3 && cClean.IndexOf(qClean, StringComparison.OrdinalIgnoreCase) >= 0) return 64;
            return 0;
        }

        static void CollectSpans(OcrResult res, double ocrScale, string qNorm, string qClean, List<SpanHit> hits)
        {
            if (res == null) return;
            foreach (OcrLine line in res.Lines)
            {
                int wc = line.Words.Count;
                if (wc == 0) continue;
                // Check contiguous word sub-spans first so horizontal menu bars ("FILE EDIT ADD PATTERNS")
                // and shortcut-suffixed rows ("Clone   Shift+Ctrl+C") click dead-center on the target words.
                int bestLineSubScore = 0;
                SpanHit bestSub = null;
                int maxSpan = Math.Min(wc, 10);
                for (int i = 0; i < wc; i++)
                {
                    StringBuilder sb = new StringBuilder();
                    double lx = 1e9, ly = 1e9, rx = 0, ry = 0;
                    for (int len = 1; len <= maxSpan && i + len <= wc; len++)
                    {
                        OcrWord wd = line.Words[i + len - 1];
                        if (len > 1) sb.Append(' ');
                        sb.Append(wd.Text);
                        Rect b = wd.BoundingRect;
                        if (b.X < lx) lx = b.X;
                        if (b.Y < ly) ly = b.Y;
                        if (b.X + b.Width > rx) rx = b.X + b.Width;
                        if (b.Y + b.Height > ry) ry = b.Y + b.Height;
                        int sc = ScoreCandidate(sb.ToString(), qNorm, qClean);
                        // Prefer tighter word spans over bloated full-line spans at equal match quality
                        if (sc > 0 && (sc > bestLineSubScore || (sc == bestLineSubScore && bestSub != null && (rx - lx) < bestSub.W * ocrScale)))
                        {
                            bestLineSubScore = sc;
                            bestSub = new SpanHit
                            {
                                Text = Normalize(sb.ToString()),
                                X = lx / ocrScale,
                                Y = ly / ocrScale,
                                W = (rx - lx) / ocrScale,
                                H = (ry - ly) / ocrScale,
                                Score = sc
                            };
                        }
                    }
                }
                if (bestSub != null) { hits.Add(bestSub); continue; }
                int lineScore = ScoreCandidate(line.Text, qNorm, qClean);
                if (lineScore > 0)
                {
                    double lx = 1e9, ly = 1e9, rx = 0, ry = 0;
                    foreach (OcrWord wd in line.Words)
                    {
                        Rect b = wd.BoundingRect;
                        if (b.X < lx) lx = b.X;
                        if (b.Y < ly) ly = b.Y;
                        if (b.X + b.Width > rx) rx = b.X + b.Width;
                        if (b.Y + b.Height > ry) ry = b.Y + b.Height;
                    }
                    hits.Add(new SpanHit { Text = Normalize(line.Text), X = lx / ocrScale, Y = ly / ocrScale, W = (rx - lx) / ocrScale, H = (ry - ly) / ocrScale, Score = lineScore });
                }
            }
        }

        internal static List<SpanHit> FindMatches(Bitmap full, string query)
        {
            List<SpanHit> hits = new List<SpanHit>();
            if (!Available || full == null) return hits;
            string qNorm = Normalize(query);
            string qClean = CleanLabel(query);
            if (qClean.Length == 0) return hits;
            OcrEngine primary = PickEngine(query, false);
            if (primary == null) return hits;
            double ocrScale;
            using (Bitmap surf = PrepareSurface(full, false, out ocrScale))
            {
                CollectSpans(RecognizeBitmap(primary, surf), ocrScale, qNorm, qClean, hits);
            }
            if (hits.Count == 0 && _zh != null && primary != _zh)
            {
                using (Bitmap surf = PrepareSurface(full, false, out ocrScale))
                    CollectSpans(RecognizeBitmap(_zh, surf), ocrScale, qNorm, qClean, hits);
            }
            if (hits.Count == 0)
            {
                using (Bitmap inv = PrepareSurface(full, true, out ocrScale))
                    CollectSpans(RecognizeBitmap(primary, inv), ocrScale, qNorm, qClean, hits);
            }
            return hits;
        }
#else
        internal static bool Available { get { return false; } }
        internal static List<Dictionary<string, object>> ScanLines(Bitmap full, Rectangle screenRegion, double imgScaleX, double imgScaleY)
        {
            return new List<Dictionary<string, object>>();
        }
        internal static List<SpanHit> FindMatches(Bitmap full, string query)
        {
            return new List<SpanHit>();
        }
#endif
    }
}
