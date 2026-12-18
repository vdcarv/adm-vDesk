using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace VDeskDesktopApp
{
    internal static class JsonHelper
    {
        [ThreadStatic]
        private static JavaScriptSerializer _tlsSerializer;

        public static JavaScriptSerializer CreateSerializer()
        {
            if (_tlsSerializer == null)
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = 67108864;
                _tlsSerializer = js;
            }
            return _tlsSerializer;
        }

        public static string Serialize(object obj)
        {
            return CreateSerializer().Serialize(obj);
        }

        public static Dictionary<string, object> DeserializeDict(string json)
        {
            if (string.IsNullOrEmpty(json)) return new Dictionary<string, object>();
            object parsed = CreateSerializer().DeserializeObject(json);
            Dictionary<string, object> dict = parsed as Dictionary<string, object>;
            return dict ?? new Dictionary<string, object>();
        }

        public static string GetStr(Dictionary<string, object> d, string key, string fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            return Convert.ToString(d[key]);
        }

        public static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            int val;
            if (int.TryParse(Convert.ToString(d[key]), out val)) return val;
            return fallback;
        }

        public static double GetDouble(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            double val;
            if (double.TryParse(Convert.ToString(d[key]), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out val))
                return val;
            return fallback;
        }

        public static long GetLong(Dictionary<string, object> d, string key, long fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            long val;
            if (long.TryParse(Convert.ToString(d[key]), out val)) return val;
            double dval;
            if (double.TryParse(Convert.ToString(d[key]), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out dval))
                return (long)dval;
            return fallback;
        }

        public static byte[] DecodeDataUrlBytes(string dataUrlOrBase64)
        {
            if (string.IsNullOrEmpty(dataUrlOrBase64)) return null;
            string b64 = dataUrlOrBase64.Trim();
            if (b64.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
            {
                int comma = b64.IndexOf(',');
                if (comma >= 0) b64 = b64.Substring(comma + 1);
            }
            if (string.IsNullOrEmpty(b64)) return null;
            return Convert.FromBase64String(b64);
        }

        public static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            object v = d[key];
            if (v is bool) return (bool)v;
            bool parsed;
            if (bool.TryParse(Convert.ToString(v), out parsed)) return parsed;
            return fallback;
        }

        public static List<Dictionary<string, object>> GetList(Dictionary<string, object> d, string key)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            if (d == null || !d.ContainsKey(key) || d[key] == null) return list;
            object raw = d[key];
            object[] arr = raw as object[];
            if (arr != null)
            {
                foreach (object item in arr)
                {
                    Dictionary<string, object> itemDict = item as Dictionary<string, object>;
                    if (itemDict != null) list.Add(itemDict);
                }
                return list;
            }
            ArrayList al = raw as ArrayList;
            if (al != null)
            {
                foreach (object item in al)
                {
                    Dictionary<string, object> itemDict = item as Dictionary<string, object>;
                    if (itemDict != null) list.Add(itemDict);
                }
            }
            return list;
        }

        public static List<string> GetStringList(Dictionary<string, object> d, string key)
        {
            List<string> list = new List<string>();
            if (d == null || !d.ContainsKey(key) || d[key] == null) return list;
            object raw = d[key];
            object[] arr = raw as object[];
            if (arr != null)
            {
                foreach (object item in arr)
                {
                    if (item != null) list.Add(Convert.ToString(item));
                }
                return list;
            }
            ArrayList al = raw as ArrayList;
            if (al != null)
            {
                foreach (object item in al)
                {
                    if (item != null) list.Add(Convert.ToString(item));
                }
            }
            return list;
        }
    }

    internal class ApiClient
    {
        public string BaseUrl;
        public string Token;

        public ApiClient(string baseUrl)
        {
            BaseUrl = (baseUrl ?? "http://localhost:3000").Trim().TrimEnd('/');
        }

        public string BuildWsUrl()
        {
            string wsBase = BaseUrl;
            if (wsBase.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                wsBase = "wss://" + wsBase.Substring(8);
            else if (wsBase.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                wsBase = "ws://" + wsBase.Substring(7);
            return wsBase + "/ws/admin";
        }

        public Dictionary<string, object> RequestJson(string method, string path, object bodyObj)
        {
            string url = BaseUrl + path;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Timeout = 15000;
            req.Accept = "application/json";
            if (!string.IsNullOrEmpty(Token))
            {
                req.Headers["Authorization"] = "Bearer " + Token;
            }
            if (bodyObj != null)
            {
                byte[] payload = Encoding.UTF8.GetBytes(JsonHelper.Serialize(bodyObj));
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = payload.Length;
                using (Stream reqStream = req.GetRequestStream())
                {
                    reqStream.Write(payload, 0, payload.Length);
                }
            }

            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    return JsonHelper.DeserializeDict(sr.ReadToEnd());
                }
            }
            catch (WebException wex)
            {
                if (wex.Response != null)
                {
                    using (StreamReader sr = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                    {
                        string raw = sr.ReadToEnd();
                        Dictionary<string, object> errDict = JsonHelper.DeserializeDict(raw);
                        string msg = JsonHelper.GetStr(errDict, "error", raw);
                        throw new InvalidOperationException(string.IsNullOrEmpty(msg) ? wex.Message : msg);
                    }
                }
                throw;
            }
        }

        public byte[] DownloadBytes(string path)
        {
            string url = BaseUrl + path;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 60000;
            if (!string.IsNullOrEmpty(Token))
            {
                req.Headers["Authorization"] = "Bearer " + Token;
            }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (MemoryStream ms = new MemoryStream())
            {
                s.CopyTo(ms);
                return ms.ToArray();
            }
        }
    }

    internal class DoubleBufferedPictureBox : Control
    {
        public readonly object ImageSyncLock = new object();
        private Image _image;
        private Size _cachedImageSize = Size.Empty;

        public Image Image
        {
            get
            {
                return _image;
            }
            set
            {
                _image = value;
                lock (ImageSyncLock)
                {
                    _cachedImageSize = value != null ? value.Size : Size.Empty;
                }
                Invalidate();
            }
        }

        public void SwapImageOnUiThread(Image img)
        {
            if (_image != null && !object.ReferenceEquals(_image, img))
            {
                try { _image.Dispose(); } catch { }
            }
            _image = img;
            lock (ImageSyncLock)
            {
                _cachedImageSize = img != null ? img.Size : Size.Empty;
            }
        }

        public void SetCanvasUnsafe(Image img)
        {
            if (_image != null && !object.ReferenceEquals(_image, img))
            {
                try { _image.Dispose(); } catch { }
            }
            _image = img;
            lock (ImageSyncLock)
            {
                _cachedImageSize = img != null ? img.Size : Size.Empty;
            }
        }

        public Size GetImageSize()
        {
            lock (ImageSyncLock)
            {
                return _cachedImageSize;
            }
        }

        public bool SaveImageCopy(string fileName, ImageFormat fmt)
        {
            if (_image == null) return false;
            _image.Save(fileName, fmt);
            return true;
        }

        public Rectangle ComputeClientDirtyRect(int rx, int ry, int rw, int rh, int frameW, int frameH)
        {
            if (frameW <= 0 || frameH <= 0 || ClientSize.Width <= 0 || ClientSize.Height <= 0)
            {
                return ClientRectangle;
            }
            RectangleF dest = ComputeImageRenderRect(ClientSize, new Size(frameW, frameH));
            if (dest.IsEmpty || dest.Width <= 0f || dest.Height <= 0f)
            {
                return ClientRectangle;
            }
            float sx = dest.Width / (float)frameW;
            float sy = dest.Height / (float)frameH;
            int x = (int)Math.Floor(dest.X + rx * sx) - 6;
            int y = (int)Math.Floor(dest.Y + ry * sy) - 6;
            int w = (int)Math.Ceiling(rw * sx) + 12;
            int h = (int)Math.Ceiling(rh * sy) + 12;
            Rectangle mapped = new Rectangle(x, y, w, h);
            mapped.Intersect(ClientRectangle);
            return mapped;
        }

        public DoubleBufferedPictureBox()
        {
            DoubleBuffered = true;
            SetStyle(
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.ResizeRedraw |
                ControlStyles.Selectable,
                true
            );
        }

        public static RectangleF ComputeImageRenderRect(Size clientSize, Size imageSize)
        {
            if (clientSize.Width <= 0 || clientSize.Height <= 0 || imageSize.Width <= 0 || imageSize.Height <= 0)
            {
                return RectangleF.Empty;
            }
            float scale = Math.Min((float)clientSize.Width / imageSize.Width, (float)clientSize.Height / imageSize.Height);
            float drawW = imageSize.Width * scale;
            float drawH = imageSize.Height * scale;
            float offX = (clientSize.Width - drawW) * 0.5f;
            float offY = (clientSize.Height - drawH) * 0.5f;
            return new RectangleF(offX, offY, drawW, drawH);
        }

        protected override void OnPaintBackground(PaintEventArgs pevent)
        {
        }

        protected override void OnPaint(PaintEventArgs pe)
        {
            Image img = _image;
            if (img != null)
            {
                RectangleF dest = ComputeImageRenderRect(ClientSize, img.Size);
                if (!dest.IsEmpty)
                {
                    using (SolidBrush bgBrush = new SolidBrush(BackColor))
                    {
                        if (dest.X > 0.5f)
                        {
                            pe.Graphics.FillRectangle(bgBrush, 0f, 0f, dest.X + 1f, ClientSize.Height);
                            float rightX = dest.Right;
                            if (rightX < ClientSize.Width)
                            {
                                pe.Graphics.FillRectangle(bgBrush, rightX, 0f, ClientSize.Width - rightX + 1f, ClientSize.Height);
                            }
                        }
                        if (dest.Y > 0.5f)
                        {
                            pe.Graphics.FillRectangle(bgBrush, 0f, 0f, ClientSize.Width, dest.Y + 1f);
                            float botY = dest.Bottom;
                            if (botY < ClientSize.Height)
                            {
                                pe.Graphics.FillRectangle(bgBrush, 0f, botY, ClientSize.Width, ClientSize.Height - botY + 1f);
                            }
                        }
                    }
                    pe.Graphics.CompositingMode = CompositingMode.SourceCopy;
                    pe.Graphics.CompositingQuality = CompositingQuality.HighSpeed;
                    pe.Graphics.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                    pe.Graphics.SmoothingMode = SmoothingMode.None;
                    pe.Graphics.InterpolationMode = (Math.Abs(dest.Width - img.Width) < 1f && Math.Abs(dest.Height - img.Height) < 1f)
                        ? InterpolationMode.NearestNeighbor
                        : InterpolationMode.Bilinear;
                    pe.Graphics.DrawImage(
                        img,
                        dest,
                        new RectangleF(0f, 0f, img.Width, img.Height),
                        GraphicsUnit.Pixel
                    );
                    pe.Graphics.CompositingMode = CompositingMode.SourceOver;
                }
                else
                {
                    pe.Graphics.Clear(BackColor);
                }
            }
            else
            {
                pe.Graphics.Clear(BackColor);
            }
            base.OnPaint(pe);
        }
    }

    internal class DoubleBufferedFlowLayoutPanel : FlowLayoutPanel
    {
        public DoubleBufferedFlowLayoutPanel()
        {
            DoubleBuffered = true;
            SetStyle(
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint,
                true
            );
        }
    }

    internal class DarkColorTable : ProfessionalColorTable
    {
        public override Color MenuBorder { get { return Color.FromArgb(46, 52, 64); } }
        public override Color MenuItemBorder { get { return Color.FromArgb(55, 62, 76); } }
        public override Color MenuItemSelected { get { return Color.FromArgb(40, 45, 56); } }
        public override Color MenuItemSelectedGradientBegin { get { return Color.FromArgb(40, 45, 56); } }
        public override Color MenuItemSelectedGradientEnd { get { return Color.FromArgb(40, 45, 56); } }
        public override Color ToolStripDropDownBackground { get { return Color.FromArgb(24, 27, 34); } }
        public override Color ImageMarginGradientBegin { get { return Color.FromArgb(24, 27, 34); } }
        public override Color ImageMarginGradientMiddle { get { return Color.FromArgb(24, 27, 34); } }
        public override Color ImageMarginGradientEnd { get { return Color.FromArgb(24, 27, 34); } }
        public override Color SeparatorDark { get { return Color.FromArgb(46, 52, 64); } }
        public override Color SeparatorLight { get { return Color.FromArgb(46, 52, 64); } }
    }

    internal class DarkMenuRenderer : ToolStripProfessionalRenderer
    {
        public DarkMenuRenderer() : base(new DarkColorTable()) { }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (e.Item != null && e.Item.ForeColor == Color.FromArgb(248, 113, 113))
            {
                e.TextColor = Color.FromArgb(248, 113, 113);
            }
            else
            {
                e.TextColor = e.Item != null && e.Item.Selected ? Color.White : Color.FromArgb(229, 231, 235);
            }
            base.OnRenderItemText(e);
        }
    }

    internal static class Branding
    {
        // vDesk Dark Obsidian + Emerald theme tokens
        public static readonly Color Emerald = Color.FromArgb(16, 185, 129);
        public static readonly Color EmeraldHover = Color.FromArgb(5, 150, 105);
        public static readonly Color EmeraldLight = Color.FromArgb(52, 211, 153);
        public static readonly Color Danger = Color.FromArgb(220, 38, 38);
        public static readonly Color DangerHover = Color.FromArgb(185, 28, 28);

        // Compatibility & Dark UI Palette
        public static readonly Color Red = Emerald;
        public static readonly Color RedHover = EmeraldHover;
        public static readonly Color Dark = Color.FromArgb(244, 245, 247);
        public static readonly Color TextPrimary = Color.FromArgb(244, 245, 247);
        public static readonly Color SidebarBg = Color.FromArgb(14, 16, 21);
        public static readonly Color SidebarBorder = Color.FromArgb(34, 38, 48);
        public static readonly Color SidebarHover = Color.FromArgb(26, 30, 38);
        public static readonly Color Bg = Color.FromArgb(11, 13, 17);
        public static readonly Color CardBg = Color.FromArgb(19, 22, 29);
        public static readonly Color SurfaceBg = Color.FromArgb(26, 30, 38);
        public static readonly Color InputBg = Color.FromArgb(16, 19, 25);
        public static readonly Color Border = Color.FromArgb(39, 44, 55);
        public static readonly Color InputBorder = Color.FromArgb(50, 56, 70);
        public static readonly Color Muted = Color.FromArgb(156, 163, 175);
        public static readonly Color Green = Color.FromArgb(16, 185, 129);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, string lParam);

        public static void SetPlaceholder(TextBox tb, string placeholder)
        {
            if (tb == null || string.IsNullOrEmpty(placeholder)) return;
            Action apply = delegate
            {
                try
                {
                    if (tb.IsHandleCreated) SendMessage(tb.Handle, 0x1501, 1, placeholder);
                }
                catch { }
            };
            if (tb.IsHandleCreated) apply();
            tb.HandleCreated += delegate { apply(); };
        }

        public static GraphicsPath CreateRoundRectPath(Rectangle rect, int radius)
        {
            GraphicsPath gp = new GraphicsPath();
            int d = Math.Max(2, radius * 2);
            if (d > rect.Width) d = rect.Width;
            if (d > rect.Height) d = rect.Height;
            gp.AddArc(rect.X, rect.Y, d, d, 180, 90);
            gp.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
            gp.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            gp.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
            gp.CloseFigure();
            return gp;
        }

        public static void FillRoundRect(Graphics g, Brush brush, Rectangle rect, int radius)
        {
            using (GraphicsPath gp = CreateRoundRectPath(rect, radius))
            {
                g.FillPath(brush, gp);
            }
        }

        public static void DrawRoundRect(Graphics g, Pen pen, Rectangle rect, int radius)
        {
            using (GraphicsPath gp = CreateRoundRectPath(rect, radius))
            {
                g.DrawPath(pen, gp);
            }
        }

        private static PointF P(float ox, float oy, float s, float x, float y)
        {
            return new PointF(ox + x * s, oy + y * s);
        }

        private static GraphicsPath CreateLeftEyeRibbonPath(float ox, float oy, float s)
        {
            GraphicsPath gp = new GraphicsPath(FillMode.Alternate);
            gp.StartFigure();
            gp.AddBezier(P(ox, oy, s, 36f, 256f), P(ox, oy, s, 102f, 344f), P(ox, oy, s, 178f, 382f), P(ox, oy, s, 256f, 382f));
            gp.AddBezier(P(ox, oy, s, 256f, 382f), P(ox, oy, s, 324f, 382f), P(ox, oy, s, 368f, 328f), P(ox, oy, s, 368f, 256f));
            gp.AddBezier(P(ox, oy, s, 368f, 256f), P(ox, oy, s, 368f, 188f), P(ox, oy, s, 320f, 144f), P(ox, oy, s, 256f, 144f));
            gp.AddLine(P(ox, oy, s, 256f, 144f), P(ox, oy, s, 222f, 164f));
            gp.AddBezier(P(ox, oy, s, 222f, 164f), P(ox, oy, s, 162f, 168f), P(ox, oy, s, 96f, 196f), P(ox, oy, s, 36f, 256f));
            gp.CloseFigure();

            gp.StartFigure();
            gp.AddBezier(P(ox, oy, s, 96f, 256f), P(ox, oy, s, 142f, 302f), P(ox, oy, s, 198f, 326f), P(ox, oy, s, 256f, 326f));
            gp.AddArc(ox + 186f * s, oy + 186f * s, Math.Max(2f, 140f * s), Math.Max(2f, 140f * s), 90f, -180f);
            gp.AddBezier(P(ox, oy, s, 256f, 186f), P(ox, oy, s, 202f, 186f), P(ox, oy, s, 146f, 210f), P(ox, oy, s, 96f, 256f));
            gp.CloseFigure();
            return gp;
        }

        // Official vDesk jade intertwined eye-ribbon mark
        public static void PaintVDeskEyeMark(Graphics g, float x, float y, float size, bool withSquare)
        {
            if (size < 6f) return;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            float ox = x;
            float oy = y;
            float eyeSize = size;

            if (withSquare)
            {
                Rectangle sqRect = new Rectangle((int)Math.Round(x), (int)Math.Round(y), Math.Max(4, (int)Math.Round(size)), Math.Max(4, (int)Math.Round(size)));
                int rad = Math.Max(4, (int)Math.Round(size * 0.22f));
                using (LinearGradientBrush sqBrush = new LinearGradientBrush(sqRect, Color.FromArgb(24, 28, 36), Color.FromArgb(14, 17, 23), 45f))
                using (Pen sqPen = new Pen(Color.FromArgb(39, 44, 55), Math.Max(1f, size * 0.025f)))
                {
                    FillRoundRect(g, sqBrush, sqRect, rad);
                    DrawRoundRect(g, sqPen, sqRect, rad);
                }
                ox = x + size * 0.07f;
                oy = y + size * 0.07f;
                eyeSize = size * 0.86f;
            }

            float s = Math.Max(8f, eyeSize) / 512f;
            RectangleF gradBox = new RectangleF(ox, oy, Math.Max(8f, eyeSize), Math.Max(8f, eyeSize));

            using (GraphicsPath leftRib = CreateLeftEyeRibbonPath(ox, oy, s))
            using (GraphicsPath rightRib = CreateLeftEyeRibbonPath(ox, oy, s))
            using (LinearGradientBrush ribABrush = new LinearGradientBrush(gradBox, Color.FromArgb(11, 114, 62), Color.FromArgb(43, 227, 122), 36f))
            using (LinearGradientBrush ribBBrush = new LinearGradientBrush(gradBox, Color.FromArgb(53, 240, 135), Color.FromArgb(12, 130, 68), 36f))
            {
                using (Matrix rot = new Matrix())
                {
                    rot.RotateAt(180f, new PointF(ox + 256f * s, oy + 256f * s));
                    rightRib.Transform(rot);
                }

                // Base left ribbon
                g.FillPath(ribABrush, leftRib);

                // Occlusion shadow + Right ribbon
                GraphicsState stTop = g.Save();
                g.SetClip(new RectangleF(ox - 4f, oy - 4f, eyeSize + 8f, 256f * s + 4f), CombineMode.Intersect);
                using (Pen shPen = new Pen(Color.FromArgb(130, 1, 14, 7), Math.Max(1.5f, 16f * s)))
                {
                    shPen.LineJoin = LineJoin.Round;
                    g.DrawPath(shPen, rightRib);
                }
                g.Restore(stTop);

                g.FillPath(ribBBrush, rightRib);
                using (Pen edgeB = new Pen(Color.FromArgb(72, 155, 255, 208), Math.Max(0.8f, 1.5f * s)))
                {
                    g.DrawPath(edgeB, rightRib);
                }

                // Bottom weave: Left ribbon crosses cleanly back over Right ribbon
                GraphicsState stBot = g.Save();
                g.SetClip(new RectangleF(ox - 4f, oy + 256f * s, eyeSize + 8f, 260f * s), CombineMode.Intersect);
                using (Pen shPen2 = new Pen(Color.FromArgb(130, 1, 14, 7), Math.Max(1.5f, 16f * s)))
                {
                    shPen2.LineJoin = LineJoin.Round;
                    g.DrawPath(shPen2, leftRib);
                }
                g.FillPath(ribABrush, leftRib);
                using (Pen edgeA = new Pen(Color.FromArgb(68, 155, 255, 208), Math.Max(0.8f, 1.5f * s)))
                {
                    g.DrawPath(edgeA, leftRib);
                }
                g.Restore(stBot);
            }

            // Center glowing jade point
            float cx = ox + 256f * s;
            float cy = oy + 256f * s;
            float rOuter = Math.Max(4f, 64f * s);
            float rMid = Math.Max(2.5f, 26f * s);
            float rCore = Math.Max(1.8f, 11.5f * s);

            using (SolidBrush bGlow1 = new SolidBrush(Color.FromArgb(36, 16, 185, 129)))
            using (SolidBrush bGlow2 = new SolidBrush(Color.FromArgb(95, 52, 211, 153)))
            using (SolidBrush bCore = new SolidBrush(Color.FromArgb(236, 253, 245)))
            {
                g.FillEllipse(bGlow1, cx - rOuter, cy - rOuter, rOuter * 2f, rOuter * 2f);
                g.FillEllipse(bGlow2, cx - rMid, cy - rMid, rMid * 2f, rMid * 2f);
                g.FillEllipse(bCore, cx - rCore, cy - rCore, rCore * 2f, rCore * 2f);
            }
        }

        private static double EaseInOutQuad(double t)
        {
            if (t <= 0.0) return 0.0;
            if (t >= 1.0) return 1.0;
            return t < 0.5 ? 2.0 * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 2.0) / 2.0;
        }

        private static double EaseOutCubic(double t)
        {
            if (t <= 0.0) return 0.0;
            if (t >= 1.0) return 1.0;
            double u = 1.0 - t;
            return 1.0 - u * u * u;
        }

        private static Color BlendRgb(Color a, Color b, float t)
        {
            if (t <= 0f) return a;
            if (t >= 1f) return b;
            int r = (int)Math.Round(a.R + (b.R - a.R) * t);
            int gr = (int)Math.Round(a.G + (b.G - a.G) * t);
            int bl = (int)Math.Round(a.B + (b.B - a.B) * t);
            return Color.FromArgb(Math.Max(0, Math.Min(255, r)), Math.Max(0, Math.Min(255, gr)), Math.Max(0, Math.Min(255, bl)));
        }

        public static void PaintObsidianEmeraldSplashBg(Graphics g, Rectangle bounds, float breath, float fadeToAppBg)
        {
            if (bounds.Width <= 0 || bounds.Height <= 0) return;
            Color edgeDark = BlendRgb(Color.FromArgb(2, 9, 6), Bg, fadeToAppBg);
            Color midEmerald = BlendRgb(Color.FromArgb(4, 21, 13), Bg, fadeToAppBg);
            Color coreEmerald = BlendRgb(Color.FromArgb(7, 39, 22), Bg, fadeToAppBg);
            g.Clear(edgeDark);

            if (fadeToAppBg >= 0.99f) return;

            float rad = Math.Max(bounds.Width, bounds.Height) * (0.58f + breath * 0.05f);
            using (GraphicsPath gp = new GraphicsPath())
            {
                float cx = bounds.X + bounds.Width * 0.5f;
                float cy = bounds.Y + bounds.Height * 0.5f;
                gp.AddEllipse(cx - rad, cy - rad, rad * 2f, rad * 2f);
                using (PathGradientBrush pgb = new PathGradientBrush(gp))
                {
                    pgb.CenterColor = coreEmerald;
                    pgb.SurroundColors = new Color[] { edgeDark };
                    ColorBlend cb = new ColorBlend(3);
                    cb.Colors = new Color[] { edgeDark, midEmerald, coreEmerald };
                    cb.Positions = new float[] { 0.0f, 0.58f, 1.0f };
                    pgb.InterpolationColors = cb;
                    g.FillRectangle(pgb, bounds);
                }
            }
        }

        public static void PaintAnimatedVDeskEye(Graphics g, float cx, float cy, float size, double elapsedSec, bool isAlertPhase, bool isResting, float masterAlpha)
        {
            if (size < 8f || masterAlpha <= 0.01f) return;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            float alphaClamp = Math.Max(0f, Math.Min(1f, masterAlpha));
            double eyeScaleY = 1.0;
            double eyeOpacity = 1.0;
            double ribbonFlexDeg = 0.0;
            double dotScale = 1.0;
            double dotPulseBoost = 0.0;
            double sheenProgress = -1.0;
            double waveProgress = -1.0;

            if (isResting)
            {
                double breathPhase = (elapsedSec % 3.0) / 3.0;
                double wave = 0.5 - 0.5 * Math.Cos(breathPhase * Math.PI * 2.0);
                dotScale = 0.96 + wave * 0.20;
                dotPulseBoost = wave * 0.35;
                double sheenCycle = elapsedSec % 3.6;
                if (sheenCycle >= 0.9 && sheenCycle <= 2.3)
                {
                    sheenProgress = (sheenCycle - 0.9) / 1.4;
                }
            }
            else
            {
                double t = Math.Max(0.0, Math.Min(2.5, elapsedSec));
                if (t < 0.42)
                {
                    double p = EaseOutCubic(t / 0.42);
                    eyeScaleY = 0.08 + 0.92 * p;
                    eyeOpacity = 0.15 + 0.85 * p;
                    dotScale = 0.72 + 0.36 * p;
                    dotPulseBoost = 0.45 * (1.0 - p);
                }
                else if (t < 0.88)
                {
                    eyeScaleY = 1.0;
                    eyeOpacity = 1.0;
                }
                else if (t < 1.18)
                {
                    double p = EaseInOutQuad((t - 0.88) / 0.30);
                    eyeScaleY = 1.0 - 0.94 * p;
                    ribbonFlexDeg = 2.6 * p;
                    dotScale = 1.0 + 0.42 * p;
                    dotPulseBoost = p;
                }
                else if (t < 1.54)
                {
                    double p = EaseOutCubic((t - 1.18) / 0.36);
                    eyeScaleY = 0.06 + 0.94 * p;
                    ribbonFlexDeg = 2.6 * (1.0 - p);
                    dotScale = 1.42 - 0.42 * p;
                    dotPulseBoost = 1.0 - p * 0.7;
                    if (isAlertPhase) waveProgress = p;
                }
                else
                {
                    double p = (t - 1.54) / 0.96;
                    double breath = 0.5 - 0.5 * Math.Cos(p * Math.PI * 2.0);
                    dotScale = 0.98 + 0.16 * breath;
                    dotPulseBoost = 0.25 * breath;
                    if (p <= 0.82) sheenProgress = p / 0.82;
                    if (isAlertPhase && p < 0.35) waveProgress = 1.0;
                }
            }

            float ox = cx - size * 0.5f;
            float oy = cy - size * 0.5f;
            float s = size / 512f;
            float sy = (float)Math.Max(0.05, eyeScaleY);
            int baseA = (int)Math.Round(255.0 * alphaClamp * eyeOpacity);
            if (baseA < 2) baseA = 2;

            // Optional radial alert pulse wave on active remote connect
            if (isAlertPhase && waveProgress >= 0.0 && waveProgress < 1.0)
            {
                float waveRad = size * (0.22f + 0.58f * (float)waveProgress);
                int waveAlpha = (int)Math.Round(135.0 * (1.0 - waveProgress) * alphaClamp);
                if (waveAlpha > 2)
                {
                    using (Pen wp = new Pen(Color.FromArgb(waveAlpha, 52, 211, 153), Math.Max(1.5f, 3.2f * s)))
                    {
                        g.DrawEllipse(wp, cx - waveRad, cy - waveRad, waveRad * 2f, waveRad * 2f);
                    }
                }
            }

            // Soft ambient aura behind the center
            float auraRad = size * (0.30f + (float)dotPulseBoost * 0.09f);
            int auraAlpha = (int)Math.Round((46.0 + dotPulseBoost * 58.0) * alphaClamp);
            using (GraphicsPath auraPath = new GraphicsPath())
            {
                auraPath.AddEllipse(cx - auraRad, cy - auraRad, auraRad * 2f, auraRad * 2f);
                using (PathGradientBrush auraBrush = new PathGradientBrush(auraPath))
                {
                    auraBrush.CenterColor = Color.FromArgb(Math.Max(1, Math.Min(255, auraAlpha)), 16, 185, 129);
                    auraBrush.SurroundColors = new Color[] { Color.FromArgb(0, 16, 185, 129) };
                    g.FillEllipse(auraBrush, cx - auraRad, cy - auraRad, auraRad * 2f, auraRad * 2f);
                }
            }

            RectangleF gradBox = new RectangleF(ox, oy, Math.Max(8f, size), Math.Max(8f, size));
            using (GraphicsPath leftRib = CreateLeftEyeRibbonPath(ox, oy, s))
            using (GraphicsPath rightRib = CreateLeftEyeRibbonPath(ox, oy, s))
            using (LinearGradientBrush ribABrush = new LinearGradientBrush(gradBox, Color.FromArgb(baseA, 11, 114, 62), Color.FromArgb(baseA, 43, 227, 122), 36f))
            using (LinearGradientBrush ribBBrush = new LinearGradientBrush(gradBox, Color.FromArgb(baseA, 53, 240, 135), Color.FromArgb(baseA, 12, 130, 68), 36f))
            {
                // Rotate right ribbon 180 + flex, left ribbon -flex, then vertically blink-scale around (cx, cy)
                using (Matrix mRight = new Matrix())
                {
                    mRight.RotateAt(180f + (float)ribbonFlexDeg, new PointF(cx, cy));
                    mRight.Translate(-cx, -cy, MatrixOrder.Append);
                    mRight.Scale(1f, sy, MatrixOrder.Append);
                    mRight.Translate(cx, cy, MatrixOrder.Append);
                    rightRib.Transform(mRight);
                }
                using (Matrix mLeft = new Matrix())
                {
                    mLeft.RotateAt(-(float)ribbonFlexDeg, new PointF(cx, cy));
                    mLeft.Translate(-cx, -cy, MatrixOrder.Append);
                    mLeft.Scale(1f, sy, MatrixOrder.Append);
                    mLeft.Translate(cx, cy, MatrixOrder.Append);
                    leftRib.Transform(mLeft);
                }

                // Base left ribbon
                g.FillPath(ribABrush, leftRib);

                // Occlusion shadow + top-right ribbon
                int shAlpha = (int)Math.Round(135.0 * alphaClamp * eyeOpacity);
                int edgeBAlpha = (int)Math.Round(76.0 * alphaClamp * eyeOpacity);
                GraphicsState stTop = g.Save();
                g.SetClip(new RectangleF(ox - 12f, oy - 12f, size + 24f, size * 0.5f + 12f), CombineMode.Intersect);
                using (Pen shPen = new Pen(Color.FromArgb(shAlpha, 1, 14, 7), Math.Max(1.5f, 16f * s)))
                {
                    shPen.LineJoin = LineJoin.Round;
                    g.DrawPath(shPen, rightRib);
                }
                g.Restore(stTop);

                g.FillPath(ribBBrush, rightRib);
                using (Pen edgeB = new Pen(Color.FromArgb(edgeBAlpha, 155, 255, 208), Math.Max(0.8f, 1.5f * s)))
                {
                    g.DrawPath(edgeB, rightRib);
                }

                // Bottom weave: Left ribbon crosses cleanly back over Right ribbon
                int edgeAAlpha = (int)Math.Round(72.0 * alphaClamp * eyeOpacity);
                GraphicsState stBot = g.Save();
                g.SetClip(new RectangleF(ox - 12f, cy, size + 24f, size * 0.5f + 12f), CombineMode.Intersect);
                using (Pen shPen2 = new Pen(Color.FromArgb(shAlpha, 1, 14, 7), Math.Max(1.5f, 16f * s)))
                {
                    shPen2.LineJoin = LineJoin.Round;
                    g.DrawPath(shPen2, leftRib);
                }
                g.FillPath(ribABrush, leftRib);
                using (Pen edgeA = new Pen(Color.FromArgb(edgeAAlpha, 155, 255, 208), Math.Max(0.8f, 1.5f * s)))
                {
                    g.DrawPath(edgeA, leftRib);
                }
                g.Restore(stBot);

                // Specular highlight gliding cleanly across both ribbons
                if (sheenProgress >= 0.0 && sheenProgress <= 1.0)
                {
                    float bandW = Math.Max(16f, size * 0.24f);
                    float sweepX = ox - bandW + (size + bandW * 2f) * (float)sheenProgress;
                    int sheenA = (int)Math.Round(105.0 * Math.Sin(sheenProgress * Math.PI) * alphaClamp * eyeOpacity);
                    if (sheenA > 2)
                    {
                        using (GraphicsPath combined = new GraphicsPath(FillMode.Winding))
                        {
                            combined.AddPath(leftRib, false);
                            combined.AddPath(rightRib, false);
                            GraphicsState stSheen = g.Save();
                            g.SetClip(combined, CombineMode.Intersect);
                            using (LinearGradientBrush sheenBrush = new LinearGradientBrush(
                                new PointF(sweepX - bandW * 0.6f, oy),
                                new PointF(sweepX + bandW * 0.6f, oy + size),
                                Color.FromArgb(0, 236, 253, 245),
                                Color.FromArgb(0, 236, 253, 245)))
                            {
                                ColorBlend scb = new ColorBlend(3);
                                scb.Colors = new Color[] {
                                    Color.FromArgb(0, 236, 253, 245),
                                    Color.FromArgb(sheenA, 236, 253, 245),
                                    Color.FromArgb(0, 236, 253, 245)
                                };
                                scb.Positions = new float[] { 0.0f, 0.5f, 1.0f };
                                sheenBrush.InterpolationColors = scb;
                                g.FillRectangle(sheenBrush, ox - 12f, oy - 12f, size + 24f, size + 24f);
                            }
                            g.Restore(stSheen);
                        }
                    }
                }
            }

            // Center glowing jade point with soft radial bloom
            float dScale = (float)dotScale;
            float rOuter = Math.Max(4f, 68f * s * dScale);
            float rMid = Math.Max(2.5f, 24f * s * dScale);
            float rCore = Math.Max(1.8f, 11.5f * s * dScale);

            int bloomAlpha = (int)Math.Round(Math.Min(255.0, (118.0 + dotPulseBoost * 95.0) * alphaClamp));
            int midAlpha = (int)Math.Round(Math.Min(255.0, (165.0 + dotPulseBoost * 75.0) * alphaClamp));
            int coreAlpha = (int)Math.Round(255.0 * alphaClamp);

            using (GraphicsPath gpGlow = new GraphicsPath())
            {
                gpGlow.AddEllipse(cx - rOuter, cy - rOuter, rOuter * 2f, rOuter * 2f);
                using (PathGradientBrush pgbGlow = new PathGradientBrush(gpGlow))
                {
                    pgbGlow.CenterColor = Color.FromArgb(bloomAlpha, 52, 211, 153);
                    pgbGlow.SurroundColors = new Color[] { Color.FromArgb(0, 16, 185, 129) };
                    g.FillEllipse(pgbGlow, cx - rOuter, cy - rOuter, rOuter * 2f, rOuter * 2f);
                }
            }
            using (SolidBrush bGlow2 = new SolidBrush(Color.FromArgb(midAlpha, 52, 211, 153)))
            using (SolidBrush bCore = new SolidBrush(Color.FromArgb(coreAlpha, 236, 253, 245)))
            {
                g.FillEllipse(bGlow2, cx - rMid, cy - rMid, rMid * 2f, rMid * 2f);
                g.FillEllipse(bCore, cx - rCore, cy - rCore, rCore * 2f, rCore * 2f);
            }
        }

        public static void PaintVDeskHorizontalWordmark(Graphics g, float x, float y, float iconSize, Color textColor, float textPt)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            PaintVDeskEyeMark(g, x, y, iconSize, false);
            float tx = x + iconSize + 10f;
            float ty = y + (iconSize - textPt * 1.45f) * 0.5f - 2f;
            using (Font f = new Font("Segoe UI", textPt, FontStyle.Bold))
            using (SolidBrush vb = new SolidBrush(EmeraldLight))
            using (SolidBrush db = new SolidBrush(textColor))
            {
                SizeF vs = g.MeasureString("v", f, 100, StringFormat.GenericTypographic);
                g.DrawString("v", f, vb, tx, ty, StringFormat.GenericTypographic);
                g.DrawString("Desk", f, db, tx + vs.Width - 1f, ty, StringFormat.GenericTypographic);
            }
        }

        public static void PaintVectorIcon(Graphics g, string icon, float x, float y, float s, Color color)
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (Pen pen = new Pen(color, Math.Max(1.4f, s * 0.1f)))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;

                if (icon == "grid")
                {
                    float cell = s * 0.36f;
                    float gap = s * 0.14f;
                    float ox = x + s * 0.08f;
                    float oy = y + s * 0.08f;
                    g.DrawRectangle(pen, ox, oy, cell, cell);
                    g.DrawRectangle(pen, ox + cell + gap, oy, cell, cell);
                    g.DrawRectangle(pen, ox, oy + cell + gap, cell, cell);
                    g.DrawRectangle(pen, ox + cell + gap, oy + cell + gap, cell, cell);
                }
                else if (icon == "monitor")
                {
                    g.DrawRectangle(pen, x + s * 0.08f, y + s * 0.12f, s * 0.84f, s * 0.56f);
                    g.DrawLine(pen, x + s * 0.5f, y + s * 0.68f, x + s * 0.5f, y + s * 0.86f);
                    g.DrawLine(pen, x + s * 0.28f, y + s * 0.86f, x + s * 0.72f, y + s * 0.86f);
                }
                else if (icon == "network")
                {
                    g.DrawRectangle(pen, x + s * 0.36f, y + s * 0.1f, s * 0.28f, s * 0.22f);
                    g.DrawRectangle(pen, x + s * 0.08f, y + s * 0.68f, s * 0.28f, s * 0.22f);
                    g.DrawRectangle(pen, x + s * 0.64f, y + s * 0.68f, s * 0.28f, s * 0.22f);
                    g.DrawLine(pen, x + s * 0.5f, y + s * 0.32f, x + s * 0.5f, y + s * 0.5f);
                    g.DrawLine(pen, x + s * 0.22f, y + s * 0.5f, x + s * 0.78f, y + s * 0.5f);
                    g.DrawLine(pen, x + s * 0.22f, y + s * 0.5f, x + s * 0.22f, y + s * 0.68f);
                    g.DrawLine(pen, x + s * 0.78f, y + s * 0.5f, x + s * 0.78f, y + s * 0.68f);
                }
                else if (icon == "users")
                {
                    g.DrawEllipse(pen, x + s * 0.22f, y + s * 0.16f, s * 0.28f, s * 0.28f);
                    g.DrawArc(pen, x + s * 0.08f, y + s * 0.54f, s * 0.56f, s * 0.42f, 195, 150);
                    g.DrawEllipse(pen, x + s * 0.56f, y + s * 0.22f, s * 0.22f, s * 0.22f);
                    g.DrawArc(pen, x + s * 0.54f, y + s * 0.56f, s * 0.38f, s * 0.34f, 220, 120);
                }
                else if (icon == "download")
                {
                    g.DrawLine(pen, x + s * 0.5f, y + s * 0.14f, x + s * 0.5f, y + s * 0.66f);
                    g.DrawLine(pen, x + s * 0.28f, y + s * 0.46f, x + s * 0.5f, y + s * 0.68f);
                    g.DrawLine(pen, x + s * 0.72f, y + s * 0.46f, x + s * 0.5f, y + s * 0.68f);
                    g.DrawLine(pen, x + s * 0.16f, y + s * 0.72f, x + s * 0.16f, y + s * 0.86f);
                    g.DrawLine(pen, x + s * 0.16f, y + s * 0.86f, x + s * 0.84f, y + s * 0.86f);
                    g.DrawLine(pen, x + s * 0.84f, y + s * 0.86f, x + s * 0.84f, y + s * 0.72f);
                }
                else if (icon == "shield")
                {
                    g.DrawPolygon(pen, new PointF[] {
                        new PointF(x + s * 0.5f, y + s * 0.08f),
                        new PointF(x + s * 0.86f, y + s * 0.22f),
                        new PointF(x + s * 0.82f, y + s * 0.58f),
                        new PointF(x + s * 0.5f, y + s * 0.92f),
                        new PointF(x + s * 0.18f, y + s * 0.58f),
                        new PointF(x + s * 0.14f, y + s * 0.22f)
                    });
                    g.DrawLine(pen, x + s * 0.36f, y + s * 0.5f, x + s * 0.46f, y + s * 0.6f);
                    g.DrawLine(pen, x + s * 0.46f, y + s * 0.6f, x + s * 0.66f, y + s * 0.38f);
                }
                else if (icon == "lock")
                {
                    g.DrawRectangle(pen, x + s * 0.18f, y + s * 0.44f, s * 0.64f, s * 0.44f);
                    g.DrawArc(pen, x + s * 0.3f, y + s * 0.14f, s * 0.4f, s * 0.46f, 180, 180);
                }
                else if (icon == "unlock")
                {
                    g.DrawRectangle(pen, x + s * 0.18f, y + s * 0.44f, s * 0.64f, s * 0.44f);
                    g.DrawArc(pen, x + s * 0.34f, y + s * 0.12f, s * 0.4f, s * 0.4f, 180, 140);
                }
                else if (icon == "refresh")
                {
                    g.DrawArc(pen, x + s * 0.16f, y + s * 0.16f, s * 0.68f, s * 0.68f, 30, 275);
                    g.DrawLine(pen, x + s * 0.78f, y + s * 0.18f, x + s * 0.82f, y + s * 0.40f);
                    g.DrawLine(pen, x + s * 0.82f, y + s * 0.40f, x + s * 0.60f, y + s * 0.36f);
                }
                else if (icon == "message")
                {
                    g.DrawRectangle(pen, x + s * 0.12f, y + s * 0.18f, s * 0.76f, s * 0.54f);
                    g.DrawLine(pen, x + s * 0.28f, y + s * 0.72f, x + s * 0.22f, y + s * 0.88f);
                    g.DrawLine(pen, x + s * 0.22f, y + s * 0.88f, x + s * 0.44f, y + s * 0.72f);
                }
                else if (icon == "search")
                {
                    g.DrawEllipse(pen, x + s * 0.14f, y + s * 0.14f, s * 0.54f, s * 0.54f);
                    g.DrawLine(pen, x + s * 0.60f, y + s * 0.60f, x + s * 0.86f, y + s * 0.86f);
                }
                else if (icon == "logout")
                {
                    g.DrawLine(pen, x + s * 0.44f, y + s * 0.16f, x + s * 0.16f, y + s * 0.16f);
                    g.DrawLine(pen, x + s * 0.16f, y + s * 0.16f, x + s * 0.16f, y + s * 0.84f);
                    g.DrawLine(pen, x + s * 0.16f, y + s * 0.84f, x + s * 0.44f, y + s * 0.84f);
                    g.DrawLine(pen, x + s * 0.40f, y + s * 0.50f, x + s * 0.86f, y + s * 0.50f);
                    g.DrawLine(pen, x + s * 0.66f, y + s * 0.30f, x + s * 0.86f, y + s * 0.50f);
                    g.DrawLine(pen, x + s * 0.66f, y + s * 0.70f, x + s * 0.86f, y + s * 0.50f);
                }
            }
        }

        public static void StyleButton(Button b, Color bg, Color fg, bool bordered)
        {
            b.BackColor = bg;
            b.ForeColor = fg;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = bordered ? 1 : 0;
            b.FlatAppearance.BorderColor = Border;
            b.Cursor = Cursors.Hand;
            b.UseVisualStyleBackColor = false;
        }

        public static void StyleDataGrid(DataGridView dgv)
        {
            dgv.BackgroundColor = CardBg;
            dgv.BorderStyle = BorderStyle.None;
            dgv.CellBorderStyle = DataGridViewCellBorderStyle.SingleHorizontal;
            dgv.GridColor = Border;
            dgv.RowHeadersVisible = false;
            dgv.EnableHeadersVisualStyles = false;
            dgv.ColumnHeadersBorderStyle = DataGridViewHeaderBorderStyle.Single;
            dgv.ColumnHeadersHeight = 38;
            dgv.ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            dgv.ColumnHeadersDefaultCellStyle.BackColor = Color.FromArgb(22, 26, 34);
            dgv.ColumnHeadersDefaultCellStyle.ForeColor = Muted;
            dgv.ColumnHeadersDefaultCellStyle.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            dgv.ColumnHeadersDefaultCellStyle.Padding = new Padding(10, 0, 10, 0);
            dgv.RowTemplate.Height = 38;
            dgv.DefaultCellStyle.BackColor = CardBg;
            dgv.DefaultCellStyle.Font = new Font("Segoe UI", 9.5f);
            dgv.DefaultCellStyle.ForeColor = TextPrimary;
            dgv.DefaultCellStyle.Padding = new Padding(10, 4, 10, 4);
            dgv.DefaultCellStyle.SelectionBackColor = Color.FromArgb(14, 52, 42);
            dgv.DefaultCellStyle.SelectionForeColor = Color.White;
            dgv.AlternatingRowsDefaultCellStyle.BackColor = Color.FromArgb(23, 27, 35);
            dgv.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            dgv.AllowUserToResizeRows = false;
        }

        public static Icon LoadAppIcon()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("vdesk.ico"))
                {
                    if (s != null) return new Icon(s);
                }
            }
            catch { }
            return SystemIcons.Application;
        }

        public static string GetSavedServerUrl(string fallback)
        {
            try
            {
                string path = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "vDesk", "Desktop", "server-url.txt");
                if (File.Exists(path))
                {
                    string v = File.ReadAllText(path, Encoding.UTF8).Trim();
                    if (!string.IsNullOrEmpty(v)) return v;
                }
            }
            catch { }
            return fallback;
        }

        public static void SaveServerUrl(string url)
        {
            try
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "vDesk", "Desktop");
                Directory.CreateDirectory(dir);
                File.WriteAllText(Path.Combine(dir, "server-url.txt"), url.Trim(), new UTF8Encoding(false));
            }
            catch { }
        }

        public static void CreateDesktopAndStartShortcuts()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string appDir = Path.Combine(localApp, "vDesk", "Desktop");
            Directory.CreateDirectory(appDir);

            // Ensure only vDesk shortcuts exist
            try
            {
                string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                foreach (string oldLnk in Directory.GetFiles(desktopDir, "*Acessa*.lnk"))
                {
                    try { File.Delete(oldLnk); } catch { }
                }
            }
            catch { }

            string icoPath = Path.Combine(appDir, "vdesk.ico");
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream s = asm.GetManifestResourceStream("vdesk.ico"))
            {
                if (s != null)
                {
                    using (FileStream fs = new FileStream(icoPath, FileMode.Create, FileAccess.Write))
                    {
                        s.CopyTo(fs);
                    }
                }
            }

            string selfExe = Assembly.GetExecutingAssembly().Location;
            string installedExe = Path.Combine(appDir, "vDesk-App.exe");
            if (!selfExe.Equals(installedExe, StringComparison.OrdinalIgnoreCase))
            {
                try { File.Copy(selfExe, installedExe, true); } catch { }
            }
            string shortcutTarget = File.Exists(installedExe) ? installedExe : selfExe;

            string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "vDesk.lnk");
            string startMenuDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "vDesk");
            Directory.CreateDirectory(startMenuDir);
            string startMenuLnk = Path.Combine(startMenuDir, "vDesk.lnk");

            string ps =
                "$ws = New-Object -ComObject WScript.Shell; " +
                "foreach($p in @('" + desktopLnk.Replace("'", "''") + "', '" + startMenuLnk.Replace("'", "''") + "')){ " +
                "$sc = $ws.CreateShortcut($p); " +
                "$sc.TargetPath = '" + shortcutTarget.Replace("'", "''") + "'; " +
                "$sc.WorkingDirectory = '" + appDir.Replace("'", "''") + "'; " +
                "$sc.IconLocation = '" + icoPath.Replace("'", "''") + ",0'; " +
                "$sc.Save(); " +
                "}";
            string encPs = Convert.ToBase64String(Encoding.Unicode.GetBytes(ps));
            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encPs);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            using (Process proc = Process.Start(psi))
            {
                proc.WaitForExit();
            }
        }

        public static void SyncInstalledExeIfPresent()
        {
            try
            {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string installedExe = Path.Combine(localApp, "vDesk", "Desktop", "vDesk-App.exe");
                string selfExe = Assembly.GetExecutingAssembly().Location;
                if (!string.IsNullOrEmpty(selfExe) && File.Exists(installedExe) && !selfExe.Equals(installedExe, StringComparison.OrdinalIgnoreCase))
                {
                    File.Copy(selfExe, installedExe, true);
                }
            }
            catch { }
        }
    }

    internal class RoundedPanel : Panel
    {
        public Color FillColor = Branding.CardBg;
        public Color StrokeColor = Branding.Border;
        public int CornerRadius = 10;

        public RoundedPanel()
        {
            DoubleBuffered = true;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            using (SolidBrush br = new SolidBrush(FillColor))
            {
                Branding.FillRoundRect(e.Graphics, br, r, CornerRadius);
            }
            if (StrokeColor != Color.Empty)
            {
                using (Pen pen = new Pen(StrokeColor, 1f))
                {
                    Branding.DrawRoundRect(e.Graphics, pen, r, CornerRadius);
                }
            }
            base.OnPaint(e);
        }
    }

    internal class RoundedInputBox : Panel
    {
        public readonly TextBox InnerBox;
        public string IconName = "";

        public RoundedInputBox(string placeholder, bool isPassword)
        {
            DoubleBuffered = true;
            Height = 40;
            BackColor = Branding.InputBg;
            Cursor = Cursors.IBeam;

            InnerBox = new TextBox();
            InnerBox.BorderStyle = BorderStyle.None;
            InnerBox.Font = new Font("Segoe UI", 9.5f);
            InnerBox.BackColor = Branding.InputBg;
            InnerBox.ForeColor = Branding.TextPrimary;
            InnerBox.UseSystemPasswordChar = isPassword;
            Branding.SetPlaceholder(InnerBox, placeholder);
            Controls.Add(InnerBox);

            Resize += delegate { LayoutInner(); };
            Click += delegate { InnerBox.Focus(); };
            LayoutInner();
        }

        public void SetIcon(string icon)
        {
            IconName = icon;
            LayoutInner();
            Invalidate();
        }

        private void LayoutInner()
        {
            int left = string.IsNullOrEmpty(IconName) ? 12 : 34;
            InnerBox.Location = new Point(left, Math.Max(6, (Height - InnerBox.PreferredHeight) / 2));
            InnerBox.Width = Math.Max(20, Width - left - 12);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            using (SolidBrush br = new SolidBrush(Branding.InputBg))
            using (Pen pen = new Pen(Branding.InputBorder, 1f))
            {
                Branding.FillRoundRect(e.Graphics, br, r, 7);
                Branding.DrawRoundRect(e.Graphics, pen, r, 7);
            }
            if (!string.IsNullOrEmpty(IconName))
            {
                Branding.PaintVectorIcon(e.Graphics, IconName, 11f, (Height - 15f) / 2f, 15f, Color.FromArgb(148, 163, 184));
            }
        }
    }

    internal class RoundedActionButton : Control
    {
        public Color FillColor = Branding.SurfaceBg;
        public Color HoverColor = Color.FromArgb(36, 42, 54);
        public Color StrokeColor = Branding.Border;
        public string IconName = "";
        public int CornerRadius = 7;
        private bool hovered = false;

        public RoundedActionButton()
        {
            DoubleBuffered = true;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            Cursor = Cursors.Hand;
            Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            ForeColor = Branding.Dark;
            Height = 34;

            MouseEnter += delegate { hovered = true; Invalidate(); };
            MouseLeave += delegate { hovered = false; Invalidate(); };
        }

        protected override void OnTextChanged(EventArgs e)
        {
            base.OnTextChanged(e);
            Invalidate();
        }

        protected override void OnEnabledChanged(EventArgs e)
        {
            base.OnEnabledChanged(e);
            Cursor = Enabled ? Cursors.Hand : Cursors.Default;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            Color bg = !Enabled ? Color.FromArgb(18, 20, 26) : (hovered ? HoverColor : FillColor);
            Color fg = !Enabled ? Color.FromArgb(88, 95, 110) : ForeColor;

            using (SolidBrush br = new SolidBrush(bg))
            {
                Branding.FillRoundRect(e.Graphics, br, r, CornerRadius);
            }
            if (StrokeColor != Color.Empty)
            {
                using (Pen p = new Pen(StrokeColor, 1f))
                {
                    Branding.DrawRoundRect(e.Graphics, p, r, CornerRadius);
                }
            }

            if (!string.IsNullOrEmpty(IconName))
            {
                SizeF ts = e.Graphics.MeasureString(Text, Font);
                float iconSize = 14f;
                float totalW = iconSize + 7f + ts.Width;
                float startX = Math.Max(10f, (Width - totalW) / 2f);
                Branding.PaintVectorIcon(e.Graphics, IconName, startX, (Height - iconSize) / 2f, iconSize, fg);
                using (SolidBrush tb = new SolidBrush(fg))
                {
                    e.Graphics.DrawString(Text, Font, tb, startX + iconSize + 7f, (Height - ts.Height) / 2f);
                }
            }
            else
            {
                using (SolidBrush tb = new SolidBrush(fg))
                using (StringFormat sf = new StringFormat())
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    e.Graphics.DrawString(Text, Font, tb, new RectangleF(0, 0, Width, Height), sf);
                }
            }
        }
    }

    internal class SidebarNavItem : Control
    {
        public string IconName = "grid";
        private bool active = false;
        private bool hovered = false;

        public bool Active
        {
            get { return active; }
            set { active = value; Invalidate(); }
        }

        public SidebarNavItem(string text, string iconName)
        {
            Text = text;
            IconName = iconName;
            DoubleBuffered = true;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            Width = 214;
            Height = 40;
            Cursor = Cursors.Hand;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);

            MouseEnter += delegate { hovered = true; Invalidate(); };
            MouseLeave += delegate { hovered = false; Invalidate(); };
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Math.Max(1, Width - 1), Math.Max(1, Height - 1));
            if (active)
            {
                using (SolidBrush br = new SolidBrush(Branding.Emerald))
                {
                    Branding.FillRoundRect(e.Graphics, br, r, 7);
                }
            }
            else if (hovered)
            {
                using (SolidBrush br = new SolidBrush(Branding.SidebarHover))
                {
                    Branding.FillRoundRect(e.Graphics, br, r, 7);
                }
            }

            Color fg = active ? Color.White : Color.FromArgb(209, 213, 219);
            Branding.PaintVectorIcon(e.Graphics, IconName, 14f, (Height - 16f) / 2f, 16f, fg);
            using (SolidBrush tb = new SolidBrush(fg))
            using (StringFormat sf = new StringFormat())
            {
                sf.LineAlignment = StringAlignment.Center;
                e.Graphics.DrawString(Text, Font, tb, new RectangleF(40f, 0f, Width - 48f, Height), sf);
            }
        }
    }

    internal class SplashOverlayPanel : Control
    {
        private readonly Stopwatch watch = new Stopwatch();
        private readonly System.Windows.Forms.Timer frameTimer;
        private readonly Action onFinished;
        private bool finishing = false;

        public SplashOverlayPanel(Action onFinished)
        {
            this.onFinished = onFinished;
            Dock = DockStyle.Fill;
            BackColor = Color.FromArgb(2, 9, 6);
            TabStop = true;
            DoubleBuffered = true;
            SetStyle(
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.ResizeRedraw,
                true
            );

            watch.Start();
            frameTimer = new System.Windows.Forms.Timer();
            frameTimer.Interval = 16;
            frameTimer.Tick += delegate
            {
                double sec = watch.Elapsed.TotalSeconds;
                if (sec >= 2.86)
                {
                    CompleteNow();
                    return;
                }
                Invalidate();
            };
            frameTimer.Start();

            Click += delegate
            {
                if (watch.ElapsedMilliseconds >= 450) CompleteNow();
            };
            KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (watch.ElapsedMilliseconds >= 450 && (e.KeyCode == Keys.Escape || e.KeyCode == Keys.Space || e.KeyCode == Keys.Enter))
                {
                    e.Handled = true;
                    CompleteNow();
                }
            };
        }

        public void CompleteNow()
        {
            if (finishing) return;
            finishing = true;
            try { if (frameTimer != null) frameTimer.Stop(); } catch { }
            try { Visible = false; } catch { }
            if (onFinished != null)
            {
                try { onFinished(); } catch { }
            }
        }

        protected override void OnPaintBackground(PaintEventArgs pevent)
        {
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            double sec = watch.Elapsed.TotalSeconds;
            float fadeToBg = 0f;
            float eyeAlpha = 1f;
            if (sec > 2.50)
            {
                float fp = (float)Math.Max(0.0, Math.Min(1.0, (sec - 2.50) / 0.34));
                fadeToBg = fp;
                eyeAlpha = 1f - fp;
            }
            float breath = 0.5f + 0.5f * (float)Math.Sin(sec * 2.5);
            Branding.PaintObsidianEmeraldSplashBg(e.Graphics, ClientRectangle, breath, fadeToBg);
            float eyeSize = Math.Max(96f, Math.Min(230f, Math.Min(ClientSize.Width, ClientSize.Height) * 0.30f));
            Branding.PaintAnimatedVDeskEye(
                e.Graphics,
                ClientSize.Width * 0.5f,
                ClientSize.Height * 0.5f,
                eyeSize,
                Math.Min(2.50, sec),
                false,
                false,
                eyeAlpha
            );
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (frameTimer != null) { frameTimer.Stop(); frameTimer.Dispose(); } } catch { }
            }
            base.Dispose(disposing);
        }
    }

    public class RemoteSessionControl : UserControl
    {
        public readonly string MachineId;
        public readonly string MachineName;
        private readonly Action<object> sendWs;
        private readonly Action<RemoteSessionControl> onRequestClose;
        private readonly Action<bool> onFullscreenChanged;

        private DoubleBufferedPictureBox screenBox;
        private Button btnMonitorPicker;
        private Button btnQualityPicker;
        private ContextMenuStrip monitorMenu;
        private ContextMenuStrip qualityMenu;
        private Button btnLockToggle;
        private Button btnToggleSide;
        private Button btnFullscreen;
        private Label lblStatus;
        private Panel sidePanel;
        private bool sideVisible = false;
        private bool isFullscreen = false;
        private bool screenHasFocus = true;
        private bool requireConsent = false;
        private bool waitingConsent = false;
        private string overlayErrorText = "";

        // Remote connection eye-blink indicator & minimalist corner HUD
        private readonly Stopwatch remoteIndicatorWatch = new Stopwatch();
        private bool remoteIndicatorAlert = false;
        private System.Windows.Forms.Timer remoteIndicatorTimer;
        private Rectangle cornerHudRect = Rectangle.Empty;

        private List<Dictionary<string, object>> monitors = new List<Dictionary<string, object>>();
        private int activeMonitorIndex = 0;
        private string activeQuality = "balanced";
        private bool isLocked;
        private long lastMoveTs = 0;
        private double lastNormX = 0.5;
        private double lastNormY = 0.5;
        private double lastSentMoveX = -1.0;
        private double lastSentMoveY = -1.0;

        private sealed class PendingFrameItem
        {
            public byte[] Bytes;
            public string DataUrl;
            public int FrameW;
            public int FrameH;
            public int RectX;
            public int RectY;
            public int RectW;
            public int RectH;
            public bool IsFull;
            public double FrameTs;
        }

        private sealed class UiFrameBlit
        {
            public Bitmap Patch;
            public int DestX;
            public int DestY;
            public int DestW;
            public int DestH;
            public int FrameW;
            public int FrameH;
            public bool IsFull;
        }

        // Off-thread persistent-canvas frame decoder with lock-free UI canvas blitting
        private readonly object frameLock = new object();
        private readonly Queue<PendingFrameItem> pendingFrames = new Queue<PendingFrameItem>();
        private readonly object uiBlitLock = new object();
        private readonly Queue<UiFrameBlit> pendingUiBlits = new Queue<UiFrameBlit>();
        private bool isDecodingFrame = false;
        private Bitmap decodeCanvas = null;
        private Bitmap canvasBmp = null;
        private volatile bool canvasSynced = false;
        private int uiNotifyPending = 0;
        private int lastKeyframeReqTick = 0;
        private int lastFpsTick = 0;
        private int lastStatusUpdateTick = 0;
        private int decodedFramesSinceTick = 0;
        private int currentFps = 0;
        private int lastCanvasW = 0;
        private int lastCanvasH = 0;

        // Files tab
        private TextBox txtCurrentPath;
        private FlowLayoutPanel pnlDrives;
        private ListView lvFiles;
        private string currentPath = "";

        // Terminal tab
        private TextBox txtTermOut;
        private TextBox txtTermCmd;

        // Processes tab
        private DataGridView dgvProcs;

        // Clipboard
        private TextBox txtClipboard;

        public bool IsFullscreen { get { return isFullscreen; } }
        public bool HasScreenFocus { get { return screenHasFocus; } }
        public int ActiveMonitorIndex { get { return activeMonitorIndex; } }
        public string ActiveQuality { get { return activeQuality; } }
        public bool RequireConsent { get { return requireConsent; } }

        public RemoteSessionControl(
            string machineId,
            string machineName,
            bool initialLocked,
            List<Dictionary<string, object>> initialMonitors,
            bool requireConsent,
            Action<object> sendWs,
            Action<RemoteSessionControl> onRequestClose,
            Action<bool> onFullscreenChanged)
        {
            this.MachineId = machineId;
            this.MachineName = machineName;
            this.isLocked = initialLocked;
            this.requireConsent = requireConsent;
            if (initialMonitors != null) this.monitors = initialMonitors;
            this.sendWs = sendWs;
            this.onRequestClose = onRequestClose;
            this.onFullscreenChanged = onFullscreenChanged;

            Dock = DockStyle.Fill;
            BackColor = Color.FromArgb(10, 12, 16);

            BuildUi();
        }

        public void StartOrResumeSession()
        {
            overlayErrorText = "";
            waitingConsent = false;
            TriggerRemoteConnectionAnimation();
            sendWs(new Dictionary<string, object> {
                { "type", "admin:session_start" },
                { "machineId", MachineId },
                { "monitorIndex", activeMonitorIndex },
                { "quality", activeQuality },
                { "requireConsent", requireConsent }
            });
            RequestFsList("");
            RequestProcesses();
        }

        public void TriggerRemoteConnectionAnimation()
        {
            remoteIndicatorAlert = true;
            remoteIndicatorWatch.Restart();
            if (remoteIndicatorTimer != null)
            {
                remoteIndicatorTimer.Interval = 16;
                if (!remoteIndicatorTimer.Enabled) remoteIndicatorTimer.Start();
            }
            if (screenBox != null && !screenBox.IsDisposed) screenBox.Invalidate();
        }

        public void UpdateMonitorsSnapshot(List<Dictionary<string, object>> nextMonitors)
        {
            if (nextMonitors == null || nextMonitors.Count == 0) return;
            // Only rebuild menu items when monitor count or resolution actually changed; NEVER reset activeMonitorIndex.
            bool changed = nextMonitors.Count != monitors.Count;
            if (!changed)
            {
                for (int i = 0; i < nextMonitors.Count; i++)
                {
                    if (JsonHelper.GetInt(nextMonitors[i], "width", 0) != JsonHelper.GetInt(monitors[i], "width", 0) ||
                        JsonHelper.GetInt(nextMonitors[i], "height", 0) != JsonHelper.GetInt(monitors[i], "height", 0))
                    {
                        changed = true;
                        break;
                    }
                }
            }
            if (changed)
            {
                monitors = nextMonitors;
                if (activeMonitorIndex >= monitors.Count) activeMonitorIndex = 0;
                PopulateMonitors();
            }
        }

        public void FocusScreen()
        {
            screenHasFocus = true;
            if (screenBox != null && !screenBox.IsDisposed) screenBox.Focus();
        }

        public void ShutdownSession()
        {
            lock (frameLock) { pendingFrames.Clear(); }
            lock (uiBlitLock)
            {
                while (pendingUiBlits.Count > 0)
                {
                    UiFrameBlit b = pendingUiBlits.Dequeue();
                    if (b != null && b.Patch != null) { try { b.Patch.Dispose(); } catch { } }
                }
            }
            try { if (remoteIndicatorTimer != null) remoteIndicatorTimer.Stop(); } catch { }
            try
            {
                if (isFullscreen)
                {
                    isFullscreen = false;
                    if (onFullscreenChanged != null) onFullscreenChanged(false);
                }
            }
            catch { }
            try
            {
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:session_end" },
                    { "machineId", MachineId }
                });
            }
            catch { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                lock (frameLock) { pendingFrames.Clear(); }
                lock (uiBlitLock)
                {
                    while (pendingUiBlits.Count > 0)
                    {
                        UiFrameBlit b = pendingUiBlits.Dequeue();
                        if (b != null && b.Patch != null) { try { b.Patch.Dispose(); } catch { } }
                    }
                }
                try { if (remoteIndicatorTimer != null) { remoteIndicatorTimer.Stop(); remoteIndicatorTimer.Dispose(); remoteIndicatorTimer = null; } } catch { }
                if (decodeCanvas != null)
                {
                    try { decodeCanvas.Dispose(); } catch { }
                    decodeCanvas = null;
                }
                if (screenBox != null)
                {
                    screenBox.SetCanvasUnsafe(null);
                    canvasBmp = null;
                }
            }
            base.Dispose(disposing);
        }

        public void ResetFrameSyncOnReconnect()
        {
            lock (frameLock)
            {
                pendingFrames.Clear();
                canvasSynced = false;
                lastKeyframeReqTick = 0;
            }
        }

        private void RequestKeyframeThrottled()
        {
            int now = Environment.TickCount;
            if (lastKeyframeReqTick != 0 && unchecked(now - lastKeyframeReqTick) < 250) return;
            lastKeyframeReqTick = now;
            try
            {
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:request_keyframe" },
                    { "machineId", MachineId }
                });
            }
            catch { }
        }

        public void EnqueueBinaryFrame(byte[] jpegBytes, int w, int h, int rx, int ry, int rw, int rh, bool isFull, double frameTs)
        {
            if (jpegBytes == null || jpegBytes.Length == 0 || IsDisposed) return;
            bool startWorker = false;
            bool needKey = false;
            lock (frameLock)
            {
                if (isFull)
                {
                    pendingFrames.Clear();
                    lastKeyframeReqTick = 0;
                }
                else if (!canvasSynced && pendingFrames.Count == 0)
                {
                    needKey = true;
                }
                else if (pendingFrames.Count >= 20)
                {
                    pendingFrames.Clear();
                    canvasSynced = false;
                    needKey = true;
                }

                if (!needKey)
                {
                    PendingFrameItem item = new PendingFrameItem();
                    item.Bytes = jpegBytes;
                    item.FrameW = w;
                    item.FrameH = h;
                    item.RectX = rx;
                    item.RectY = ry;
                    item.RectW = rw;
                    item.RectH = rh;
                    item.IsFull = isFull;
                    item.FrameTs = frameTs;
                    pendingFrames.Enqueue(item);
                }

                if (!isDecodingFrame && pendingFrames.Count > 0)
                {
                    isDecodingFrame = true;
                    startWorker = true;
                }
            }
            if (needKey)
            {
                RequestKeyframeThrottled();
                try
                {
                    double ackTs = frameTs > 1000000000000.0 ? frameTs : (double)Environment.TickCount;
                    sendWs(new Dictionary<string, object> {
                        { "type", "admin:frame_ack" },
                        { "machineId", MachineId },
                        { "ts", ackTs },
                        { "congested", true }
                    });
                }
                catch { }
            }
            if (startWorker) ThreadPool.QueueUserWorkItem(DecodeFrameLoop);
        }

        public void EnqueueFrame(string dataUrl, int w, int h)
        {
            if (string.IsNullOrEmpty(dataUrl) || IsDisposed) return;
            bool startWorker = false;
            lock (frameLock)
            {
                pendingFrames.Clear();
                PendingFrameItem item = new PendingFrameItem();
                item.DataUrl = dataUrl;
                item.FrameW = w;
                item.FrameH = h;
                item.IsFull = true;
                pendingFrames.Enqueue(item);
                if (!isDecodingFrame)
                {
                    isDecodingFrame = true;
                    startWorker = true;
                }
            }
            if (startWorker)
            {
                ThreadPool.QueueUserWorkItem(DecodeFrameLoop);
            }
        }

        private void DecodeFrameLoop(object state)
        {
            bool scheduleFollowUp = false;
            try
            {
                while (true)
                {
                    PendingFrameItem item = null;
                    bool queueCongested = false;
                    lock (frameLock)
                    {
                        if (pendingFrames.Count == 0 || IsDisposed)
                        {
                            return;
                        }
                        item = pendingFrames.Dequeue();
                        queueCongested = (pendingFrames.Count >= 10);
                    }

                    byte[] jpeg = null;
                    try
                    {
                        jpeg = item.Bytes ?? JsonHelper.DecodeDataUrlBytes(item.DataUrl);
                    }
                    catch
                    {
                        jpeg = null;
                    }
                    if (jpeg == null || jpeg.Length == 0) continue;

                    bool updated = false;
                    bool requestKey = false;
                    int rw = item.FrameW;
                    int rh = item.FrameH;

                    try
                    {
                        using (MemoryStream ms = new MemoryStream(jpeg, 0, jpeg.Length, false))
                        using (Image tmp = Image.FromStream(ms, false, false))
                        {
                            if (rw <= 0) rw = tmp.Width;
                            if (rh <= 0) rh = tmp.Height;

                            if (IsDisposed || screenBox == null || screenBox.IsDisposed)
                            {
                                return;
                            }

                            bool decodeSizeChanged = (decodeCanvas == null || decodeCanvas.Width != rw || decodeCanvas.Height != rh);
                            if (!item.IsFull && (decodeSizeChanged || !canvasSynced))
                            {
                                requestKey = true;
                            }
                            else
                            {
                                if (decodeSizeChanged)
                                {
                                    if (decodeCanvas != null) { try { decodeCanvas.Dispose(); } catch { } }
                                    decodeCanvas = new Bitmap(rw, rh, PixelFormat.Format32bppPArgb);
                                    decodeCanvas.SetResolution(96f, 96f);
                                }

                                int dx = 0;
                                int dy = 0;
                                int dw = rw;
                                int dh = rh;

                                // Decompress JPEG and composite onto decodeCanvas WITHOUT holding ImageSyncLock
                                using (Graphics gd = Graphics.FromImage(decodeCanvas))
                                {
                                    gd.CompositingMode = CompositingMode.SourceCopy;
                                    gd.CompositingQuality = CompositingQuality.HighSpeed;
                                    gd.InterpolationMode = InterpolationMode.NearestNeighbor;
                                    gd.PixelOffsetMode = PixelOffsetMode.HighSpeed;

                                    if (item.IsFull)
                                    {
                                        if (tmp.Width == rw && tmp.Height == rh)
                                        {
                                            gd.DrawImageUnscaled(tmp, 0, 0);
                                        }
                                        else
                                        {
                                            gd.DrawImage(tmp, new Rectangle(0, 0, rw, rh), new Rectangle(0, 0, tmp.Width, tmp.Height), GraphicsUnit.Pixel);
                                        }
                                        canvasSynced = true;
                                    }
                                    else
                                    {
                                        dx = Math.Max(0, Math.Min(rw - 1, item.RectX));
                                        dy = Math.Max(0, Math.Min(rh - 1, item.RectY));
                                        dw = Math.Max(1, Math.Min(rw - dx, item.RectW > 0 ? item.RectW : tmp.Width));
                                        dh = Math.Max(1, Math.Min(rh - dy, item.RectH > 0 ? item.RectH : tmp.Height));
                                        gd.DrawImage(tmp, new Rectangle(dx, dy, dw, dh), new Rectangle(0, 0, tmp.Width, tmp.Height), GraphicsUnit.Pixel);
                                    }
                                }

                                // Prepare detached patch bitmap off the UI thread so OnPaint NEVER takes a lock
                                Bitmap uiPatch = new Bitmap(dw, dh, PixelFormat.Format32bppPArgb);
                                uiPatch.SetResolution(96f, 96f);
                                using (Graphics gp = Graphics.FromImage(uiPatch))
                                {
                                    gp.CompositingMode = CompositingMode.SourceCopy;
                                    gp.CompositingQuality = CompositingQuality.HighSpeed;
                                    gp.InterpolationMode = InterpolationMode.NearestNeighbor;
                                    gp.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                                    if (item.IsFull)
                                    {
                                        gp.DrawImageUnscaled(decodeCanvas, 0, 0);
                                    }
                                    else
                                    {
                                        gp.DrawImage(decodeCanvas, new Rectangle(0, 0, dw, dh), new Rectangle(dx, dy, dw, dh), GraphicsUnit.Pixel);
                                    }
                                }

                                UiFrameBlit blit = new UiFrameBlit();
                                blit.Patch = uiPatch;
                                blit.DestX = dx;
                                blit.DestY = dy;
                                blit.DestW = dw;
                                blit.DestH = dh;
                                blit.FrameW = rw;
                                blit.FrameH = rh;
                                blit.IsFull = item.IsFull;

                                lock (uiBlitLock)
                                {
                                    if (item.IsFull)
                                    {
                                        while (pendingUiBlits.Count > 0)
                                        {
                                            UiFrameBlit oldBlit = pendingUiBlits.Dequeue();
                                            if (oldBlit != null && oldBlit.Patch != null) { try { oldBlit.Patch.Dispose(); } catch { } }
                                        }
                                    }
                                    pendingUiBlits.Enqueue(blit);
                                }
                                updated = true;
                            }
                        }
                    }
                    catch
                    {
                        if (!item.IsFull)
                        {
                            canvasSynced = false;
                            requestKey = true;
                        }
                    }

                    // Always acknowledge frame so agent pipelining & congestion control never stall
                    try
                    {
                        double ackTs = item.FrameTs > 1000000000000.0 ? item.FrameTs : (double)Environment.TickCount;
                        sendWs(new Dictionary<string, object> {
                            { "type", "admin:frame_ack" },
                            { "machineId", MachineId },
                            { "ts", ackTs },
                            { "congested", queueCongested || requestKey }
                        });
                    }
                    catch { }

                    if (requestKey)
                    {
                        RequestKeyframeThrottled();
                        continue;
                    }
                    if (!updated) continue;

                    lastCanvasW = rw;
                    lastCanvasH = rh;
                    Interlocked.Increment(ref decodedFramesSinceTick);

                    if (Interlocked.CompareExchange(ref uiNotifyPending, 1, 0) == 0)
                    {
                        if (!IsDisposed && IsHandleCreated)
                        {
                            try
                            {
                                BeginInvoke((MethodInvoker)delegate
                                {
                                    Interlocked.Exchange(ref uiNotifyPending, 0);
                                    if (IsDisposed || screenBox == null || screenBox.IsDisposed)
                                    {
                                        lock (uiBlitLock)
                                        {
                                            while (pendingUiBlits.Count > 0)
                                            {
                                                UiFrameBlit d = pendingUiBlits.Dequeue();
                                                if (d != null && d.Patch != null) { try { d.Patch.Dispose(); } catch { } }
                                            }
                                        }
                                        return;
                                    }

                                    List<UiFrameBlit> batch = new List<UiFrameBlit>();
                                    lock (uiBlitLock)
                                    {
                                        while (pendingUiBlits.Count > 0)
                                        {
                                            batch.Add(pendingUiBlits.Dequeue());
                                        }
                                    }

                                    bool needFullInvalidate = false;
                                    Rectangle dirtyUnion = Rectangle.Empty;

                                    foreach (UiFrameBlit b in batch)
                                    {
                                        if (b == null || b.Patch == null) continue;
                                        try
                                        {
                                            bool dispSizeChanged = (canvasBmp == null || canvasBmp.Width != b.FrameW || canvasBmp.Height != b.FrameH);
                                            if (dispSizeChanged)
                                            {
                                                Bitmap nextCanvas = new Bitmap(b.FrameW, b.FrameH, PixelFormat.Format32bppPArgb);
                                                nextCanvas.SetResolution(96f, 96f);
                                                screenBox.SwapImageOnUiThread(nextCanvas);
                                                canvasBmp = nextCanvas;
                                                needFullInvalidate = true;
                                            }
                                            using (Graphics g = Graphics.FromImage(canvasBmp))
                                            {
                                                g.CompositingMode = CompositingMode.SourceCopy;
                                                g.CompositingQuality = CompositingQuality.HighSpeed;
                                                g.InterpolationMode = InterpolationMode.NearestNeighbor;
                                                g.PixelOffsetMode = PixelOffsetMode.HighSpeed;
                                                if (b.IsFull && b.DestW == b.FrameW && b.DestH == b.FrameH)
                                                {
                                                    g.DrawImageUnscaled(b.Patch, 0, 0);
                                                }
                                                else
                                                {
                                                    g.DrawImageUnscaled(b.Patch, b.DestX, b.DestY);
                                                }
                                            }
                                            if (b.IsFull || dispSizeChanged)
                                            {
                                                needFullInvalidate = true;
                                            }
                                            else if (!needFullInvalidate)
                                            {
                                                Rectangle dr = screenBox.ComputeClientDirtyRect(b.DestX, b.DestY, b.DestW, b.DestH, b.FrameW, b.FrameH);
                                                if (dr.IsEmpty || dr.Width <= 0 || dr.Height <= 0) needFullInvalidate = true;
                                                else dirtyUnion = dirtyUnion.IsEmpty ? dr : Rectangle.Union(dirtyUnion, dr);
                                            }
                                        }
                                        finally
                                        {
                                            try { b.Patch.Dispose(); } catch { }
                                        }
                                    }

                                    bool wasWaiting = waitingConsent;
                                    waitingConsent = false;
                                    overlayErrorText = "";
                                    if (wasWaiting)
                                    {
                                        TriggerRemoteConnectionAnimation();
                                    }
                                    else if (remoteIndicatorAlert || needFullInvalidate || dirtyUnion.IsEmpty || dirtyUnion.Width <= 0 || dirtyUnion.Height <= 0)
                                    {
                                        screenBox.Invalidate();
                                    }
                                    else
                                    {
                                        screenBox.Invalidate(dirtyUnion);
                                    }

                                    int framesBatch = Interlocked.Exchange(ref decodedFramesSinceTick, 0);
                                    int now = Environment.TickCount;
                                    if (lastFpsTick == 0) lastFpsTick = now;
                                    int elapsed = unchecked(now - lastFpsTick);
                                    if (elapsed >= 1000)
                                    {
                                        currentFps = (int)Math.Round(framesBatch * 1000.0 / Math.Max(1, elapsed));
                                        lastFpsTick = now;
                                    }
                                    else if (framesBatch > 0)
                                    {
                                        // Preserve accumulated count until 1s window finishes
                                        Interlocked.Add(ref decodedFramesSinceTick, framesBatch);
                                    }

                                    if (lastStatusUpdateTick == 0 || unchecked(now - lastStatusUpdateTick) >= 280)
                                    {
                                        lastStatusUpdateTick = now;
                                        string fpsText = currentFps > 0 ? "  •  " + currentFps + " fps" : "";
                                        lblStatus.ForeColor = Color.FromArgb(74, 222, 128);
                                        lblStatus.Text = "● " + lastCanvasW + "x" + lastCanvasH + " ao vivo" + fpsText;
                                    }
                                });
                            }
                            catch
                            {
                                Interlocked.Exchange(ref uiNotifyPending, 0);
                            }
                        }
                        else
                        {
                            Interlocked.Exchange(ref uiNotifyPending, 0);
                        }
                    }
                }
            }
            finally
            {
                lock (frameLock)
                {
                    if (!IsDisposed && pendingFrames.Count > 0)
                    {
                        scheduleFollowUp = true;
                    }
                    else
                    {
                        isDecodingFrame = false;
                    }
                }
                if (scheduleFollowUp)
                {
                    ThreadPool.QueueUserWorkItem(DecodeFrameLoop);
                }
            }
        }

        private ContextMenuStrip CreateDarkMenu()
        {
            ContextMenuStrip cms = new ContextMenuStrip();
            cms.Renderer = new DarkMenuRenderer();
            cms.BackColor = Color.FromArgb(24, 27, 34);
            cms.ForeColor = Color.FromArgb(229, 231, 235);
            cms.Font = new Font("Segoe UI", 9f);
            cms.ShowImageMargin = false;
            cms.Padding = new Padding(4);
            return cms;
        }

        private Panel MakeBarSeparator()
        {
            Panel sep = new Panel();
            sep.Width = 1;
            sep.Height = 24;
            sep.BackColor = Color.FromArgb(42, 47, 58);
            sep.Margin = new Padding(2, 4, 10, 0);
            return sep;
        }

        private void BuildUi()
        {
            Panel topBar = new Panel();
            topBar.Dock = DockStyle.Top;
            topBar.Height = 52;
            topBar.BackColor = Color.FromArgb(20, 22, 27);
            topBar.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Color.FromArgb(36, 40, 50)))
                {
                    e.Graphics.DrawLine(p, 0, topBar.Height - 1, topBar.Width, topBar.Height - 1);
                }
            };

            Panel leftInfo = new Panel();
            leftInfo.Dock = DockStyle.Left;
            leftInfo.Width = 236;
            leftInfo.BackColor = Color.FromArgb(20, 22, 27);
            leftInfo.Cursor = Cursors.Hand;
            leftInfo.Click += delegate { TriggerRemoteConnectionAnimation(); };
            leftInfo.Paint += delegate(object s, PaintEventArgs e)
            {
                Branding.PaintVDeskEyeMark(e.Graphics, 14f, 12f, 28f, true);
                using (Pen p = new Pen(Color.FromArgb(38, 43, 53)))
                {
                    e.Graphics.DrawLine(p, leftInfo.Width - 1, 10, leftInfo.Width - 1, leftInfo.Height - 10);
                }
            };

            Label lblTitle = new Label();
            lblTitle.UseMnemonic = false;
            lblTitle.Text = MachineName;
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            lblTitle.AutoSize = false;
            lblTitle.Width = 176;
            lblTitle.Height = 18;
            lblTitle.Location = new Point(50, 7);
            leftInfo.Controls.Add(lblTitle);

            lblStatus = new Label();
            lblStatus.UseMnemonic = false;
            lblStatus.Text = "● Conectando vídeo...";
            lblStatus.ForeColor = Color.FromArgb(251, 191, 36);
            lblStatus.Font = new Font("Segoe UI", 8.2f, FontStyle.Bold);
            lblStatus.AutoSize = false;
            lblStatus.Width = 176;
            lblStatus.Height = 17;
            lblStatus.Location = new Point(50, 27);
            leftInfo.Controls.Add(lblStatus);

            Panel rightBar = new Panel();
            rightBar.Dock = DockStyle.Right;
            rightBar.Width = 330;
            rightBar.BackColor = Color.FromArgb(20, 22, 27);

            btnFullscreen = MakeToolButton("Tela Cheia", Color.FromArgb(32, 36, 44), Color.FromArgb(52, 58, 70));
            btnFullscreen.AutoSize = false;
            btnFullscreen.Width = 96;
            btnFullscreen.Height = 30;
            btnFullscreen.Location = new Point(4, 11);
            btnFullscreen.Click += delegate { ToggleFullscreen(); };
            rightBar.Controls.Add(btnFullscreen);

            btnToggleSide = MakeToolButton("Ferramentas", Color.FromArgb(32, 36, 44), Color.FromArgb(52, 58, 70));
            btnToggleSide.AutoSize = false;
            btnToggleSide.Width = 104;
            btnToggleSide.Height = 30;
            btnToggleSide.Location = new Point(106, 11);
            btnToggleSide.Click += delegate { ToggleSideTools(); };
            rightBar.Controls.Add(btnToggleSide);

            Button btnCloseSession = MakeToolButton("Desconectar", Branding.Danger, Color.Empty);
            btnCloseSession.AutoSize = false;
            btnCloseSession.Width = 104;
            btnCloseSession.Height = 30;
            btnCloseSession.Location = new Point(216, 11);
            btnCloseSession.Click += delegate
            {
                if (onRequestClose != null) onRequestClose(this);
            };
            rightBar.Controls.Add(btnCloseSession);

            FlowLayoutPanel flow = new FlowLayoutPanel();
            flow.Dock = DockStyle.Fill;
            flow.WrapContents = false;
            flow.AutoScroll = false;
            flow.BackColor = Color.FromArgb(20, 22, 27);
            flow.Padding = new Padding(10, 11, 6, 9);

            monitorMenu = CreateDarkMenu();
            btnMonitorPicker = MakeToolButton("Monitor 1 ▾", Color.FromArgb(30, 34, 42), Color.FromArgb(50, 56, 68));
            PopulateMonitors();
            btnMonitorPicker.Click += delegate
            {
                monitorMenu.Show(btnMonitorPicker, new Point(0, btnMonitorPicker.Height + 3));
            };
            flow.Controls.Add(btnMonitorPicker);

            qualityMenu = CreateDarkMenu();
            btnQualityPicker = MakeToolButton("Qualidade: HD ▾", Color.FromArgb(30, 34, 42), Color.FromArgb(50, 56, 68));
            ToolStripMenuItem qLow = new ToolStripMenuItem("Rápida (Rede lenta)");
            qLow.Click += delegate { SetQuality("low", "Qualidade: Rápida ▾"); };
            ToolStripMenuItem qBal = new ToolStripMenuItem("HD Padrão (Recomendada)");
            qBal.Click += delegate { SetQuality("balanced", "Qualidade: HD ▾"); };
            ToolStripMenuItem qHigh = new ToolStripMenuItem("Full HD Nativa (100%)");
            qHigh.Click += delegate { SetQuality("high", "Qualidade: Full HD ▾"); };
            qualityMenu.Items.AddRange(new ToolStripItem[] { qLow, qBal, qHigh });
            btnQualityPicker.Click += delegate
            {
                qualityMenu.Show(btnQualityPicker, new Point(0, btnQualityPicker.Height + 3));
            };
            flow.Controls.Add(btnQualityPicker);

            flow.Controls.Add(MakeBarSeparator());

            btnLockToggle = MakeToolButton(isLocked ? "Desbloquear PC" : "Bloquear PC", isLocked ? Branding.Emerald : Branding.Danger, Color.Empty);
            btnLockToggle.Click += delegate
            {
                isLocked = !isLocked;
                SendAction(isLocked ? "lock" : "unlock");
                UpdateLockButton();
            };
            flow.Controls.Add(btnLockToggle);

            ContextMenuStrip shortcutsMenu = CreateDarkMenu();
            ToolStripMenuItem miWinD = new ToolStripMenuItem("Mostrar Área de Trabalho (Win+D)");
            miWinD.Click += delegate { SendCombo("win_d"); };
            ToolStripMenuItem miWinE = new ToolStripMenuItem("Abrir Explorador (Win+E)");
            miWinE.Click += delegate { SendLaunch("explorer", null); };
            ToolStripMenuItem miBrowser = new ToolStripMenuItem("Abrir Navegador");
            miBrowser.Click += delegate { SendLaunch("browser", null); };
            ToolStripMenuItem miTaskMgr = new ToolStripMenuItem("Gerenciador de Tarefas");
            miTaskMgr.Click += delegate { SendCombo("task_mgr"); };
            ToolStripMenuItem miAltTab = new ToolStripMenuItem("Alternar Janelas (Alt+Tab)");
            miAltTab.Click += delegate { SendCombo("alt_tab"); };
            ToolStripMenuItem miAltF4 = new ToolStripMenuItem("Fechar Janela (Alt+F4)");
            miAltF4.Click += delegate { SendCombo("alt_f4"); };
            ToolStripMenuItem miCad = new ToolStripMenuItem("Ctrl + Alt + Del");
            miCad.Click += delegate { SendCombo("ctrl_alt_del"); };
            ToolStripMenuItem miSwitchUser = new ToolStripMenuItem("Trocar Usuário Windows");
            miSwitchUser.Click += delegate { SendCombo("switch_user"); };
            ToolStripMenuItem miWinL = new ToolStripMenuItem("Bloquear Tela (Win+L)");
            miWinL.Click += delegate { SendCombo("win_l"); };
            ToolStripMenuItem miReboot = new ToolStripMenuItem("Reiniciar Windows (SO)");
            miReboot.ForeColor = Color.FromArgb(248, 113, 113);
            miReboot.Click += delegate
            {
                if (MessageBox.Show("Reiniciar o Windows de " + MachineName + " agora?", "Confirmar Reinicialização", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes)
                {
                    SendAction("reboot_os");
                }
            };
            shortcutsMenu.Items.AddRange(new ToolStripItem[] {
                miWinD, miWinE, miBrowser, miTaskMgr, miAltTab, miAltF4, miCad, miSwitchUser, miWinL, new ToolStripSeparator(), miReboot
            });

            Button btnShortcuts = MakeToolButton("Atalhos ▾", Color.FromArgb(32, 36, 44), Color.FromArgb(52, 58, 70));
            btnShortcuts.Click += delegate
            {
                shortcutsMenu.Show(btnShortcuts, new Point(0, btnShortcuts.Height + 3));
            };
            flow.Controls.Add(btnShortcuts);

            Button btnSnapshot = MakeToolButton("Salvar Print", Color.FromArgb(32, 36, 44), Color.FromArgb(52, 58, 70));
            btnSnapshot.Click += delegate { SaveCurrentSnapshot(); };
            flow.Controls.Add(btnSnapshot);

            topBar.Controls.Add(flow);
            topBar.Controls.Add(rightBar);
            topBar.Controls.Add(leftInfo);

            sidePanel = new Panel();
            sidePanel.Dock = DockStyle.Right;
            sidePanel.Width = 420;
            sidePanel.BackColor = Branding.CardBg;
            sidePanel.Visible = false;
            sidePanel.Padding = new Padding(1, 0, 0, 0);
            sidePanel.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Color.FromArgb(40, 45, 56)))
                {
                    e.Graphics.DrawLine(p, 0, 0, 0, sidePanel.Height);
                }
            };
            BuildSideTools();

            screenBox = new DoubleBufferedPictureBox();
            screenBox.Dock = DockStyle.Fill;
            screenBox.TabStop = true;
            screenBox.BackColor = Color.FromArgb(4, 14, 9);
            screenBox.Cursor = Cursors.Default;
            screenBox.MouseEnter += delegate { screenHasFocus = true; };
            screenBox.MouseDown += OnScreenMouseDown;
            screenBox.MouseUp += OnScreenMouseUp;
            screenBox.MouseMove += OnScreenMouseMove;
            screenBox.MouseWheel += OnScreenMouseWheel;
            screenBox.Paint += delegate(object s, PaintEventArgs e)
            {
                bool hasVideo = !screenBox.GetImageSize().IsEmpty;
                double indSec = remoteIndicatorWatch.IsRunning ? remoteIndicatorWatch.Elapsed.TotalSeconds : 99.0;
                int cwClient = screenBox.ClientSize.Width;
                int chClient = screenBox.ClientSize.Height;
                if (cwClient <= 0 || chClient <= 0) return;

                cornerHudRect = (hasVideo && !remoteIndicatorAlert)
                    ? new Rectangle(Math.Max(8, cwClient - 56), 14, 42, 42)
                    : Rectangle.Empty;

                if (!hasVideo)
                {
                    bool hasErr = !string.IsNullOrEmpty(overlayErrorText);
                    if (hasErr || waitingConsent)
                    {
                        int cw = 430;
                        int ch = 190;
                        int x = (cwClient - cw) / 2;
                        int y = (chClient - ch) / 2;
                        Color accentColor = hasErr ? Branding.Danger : Color.FromArgb(245, 158, 11);
                        using (SolidBrush cardBg = new SolidBrush(Color.FromArgb(20, 23, 30)))
                        using (SolidBrush topStrip = new SolidBrush(accentColor))
                        using (Pen cardBorder = new Pen(Color.FromArgb(42, 48, 60)))
                        {
                            e.Graphics.FillRectangle(cardBg, x, y, cw, ch);
                            e.Graphics.FillRectangle(topStrip, x, y, cw, 3);
                            e.Graphics.DrawRectangle(cardBorder, x, y, cw, ch);
                        }
                        Branding.PaintVDeskEyeMark(e.Graphics, x + (cw - 46f) / 2f, y + 22f, 46f, true);
                        using (Font f1 = new Font("Segoe UI", 12.5f, FontStyle.Bold))
                        using (Font f2 = new Font("Segoe UI", 9f))
                        using (SolidBrush b1 = new SolidBrush(Color.White))
                        using (SolidBrush b2 = new SolidBrush(hasErr ? Color.FromArgb(252, 165, 165) : Color.FromArgb(170, 178, 192)))
                        using (StringFormat sf = new StringFormat())
                        {
                            sf.Alignment = StringAlignment.Center;
                            string line1 = hasErr ? overlayErrorText : "Aguardando permissão do usuário...";
                            string line2 = hasErr
                                ? "Feche esta aba ou tente conectar novamente."
                                : "Uma solicitação de aceite foi exibida na tela de " + MachineName + ".";
                            e.Graphics.DrawString(MachineName, f1, b1, x + cw / 2f, y + 82, sf);
                            e.Graphics.DrawString(line1, f2, b2, new RectangleF(x + 18, y + 112, cw - 36, 36), sf);
                            e.Graphics.DrawString(line2, f2, b2, new RectangleF(x + 18, y + 146, cw - 36, 36), sf);
                        }
                        return;
                    }

                    // Clean obsidian-emerald remote alert animation while connecting first frame (no text/clutter)
                    float breath = 0.5f + 0.5f * (float)Math.Sin(indSec * 2.4);
                    Branding.PaintObsidianEmeraldSplashBg(e.Graphics, screenBox.ClientRectangle, breath, 0f);
                    float eyeSz = Math.Max(84f, Math.Min(195f, Math.Min(cwClient, chClient) * 0.28f));
                    double animSec = indSec <= 2.50 ? indSec : 2.50;
                    bool restingWait = indSec > 2.50;
                    Branding.PaintAnimatedVDeskEye(e.Graphics, cwClient * 0.5f, chClient * 0.5f, eyeSz, restingWait ? indSec : animSec, true, restingWait, 1f);
                    return;
                }

                // Live video active: play 2.5s dimmed HUD alert, then calm corner resting eye HUD
                if (remoteIndicatorAlert && indSec <= 2.92)
                {
                    float alpha = 1f;
                    if (indSec > 2.50)
                    {
                        alpha = (float)Math.Max(0.0, Math.Min(1.0, 1.0 - (indSec - 2.50) / 0.42));
                    }
                    int dimAlpha = (int)Math.Round(176.0 * alpha);
                    if (dimAlpha > 1)
                    {
                        using (SolidBrush dimBrush = new SolidBrush(Color.FromArgb(dimAlpha, 4, 21, 13)))
                        {
                            e.Graphics.FillRectangle(dimBrush, screenBox.ClientRectangle);
                        }
                    }
                    float eyeSz = Math.Max(78f, Math.Min(185f, Math.Min(cwClient, chClient) * 0.26f));
                    Branding.PaintAnimatedVDeskEye(
                        e.Graphics,
                        cwClient * 0.5f,
                        chClient * 0.5f,
                        eyeSz,
                        Math.Min(2.50, indSec),
                        true,
                        false,
                        alpha
                    );
                }
                else if (!cornerHudRect.IsEmpty)
                {
                    e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    using (SolidBrush hudBg = new SolidBrush(Color.FromArgb(208, 4, 21, 13)))
                    using (Pen hudBorder = new Pen(Color.FromArgb(95, 16, 185, 129), 1.2f))
                    {
                        Branding.FillRoundRect(e.Graphics, hudBg, cornerHudRect, 11);
                        Branding.DrawRoundRect(e.Graphics, hudBorder, cornerHudRect, 11);
                    }
                    Branding.PaintAnimatedVDeskEye(
                        e.Graphics,
                        cornerHudRect.X + cornerHudRect.Width * 0.5f,
                        cornerHudRect.Y + cornerHudRect.Height * 0.5f,
                        28f,
                        indSec,
                        false,
                        true,
                        0.96f
                    );
                }
            };

            remoteIndicatorTimer = new System.Windows.Forms.Timer();
            remoteIndicatorTimer.Interval = 16;
            remoteIndicatorTimer.Tick += delegate
            {
                if (IsDisposed || screenBox == null || screenBox.IsDisposed) return;
                if (!remoteIndicatorWatch.IsRunning) return;
                double sec = remoteIndicatorWatch.Elapsed.TotalSeconds;
                if (remoteIndicatorAlert)
                {
                    bool hasVideo = !screenBox.GetImageSize().IsEmpty;
                    if (hasVideo && sec > 2.92)
                    {
                        remoteIndicatorAlert = false;
                        remoteIndicatorTimer.Interval = 110;
                    }
                    screenBox.Invalidate();
                }
                else
                {
                    if (!cornerHudRect.IsEmpty)
                    {
                        Rectangle r = cornerHudRect;
                        r.Inflate(4, 4);
                        screenBox.Invalidate(r);
                    }
                }
            };

            Controls.Add(screenBox);
            Controls.Add(sidePanel);
            Controls.Add(topBar);
            screenBox.BringToFront();
        }

        private void SetQuality(string preset, string buttonLabel)
        {
            activeQuality = preset;
            btnQualityPicker.Text = buttonLabel;
            SendSessionConfig();
        }

        private void ToggleSideTools()
        {
            sideVisible = !sideVisible;
            sidePanel.Visible = sideVisible;
            btnToggleSide.Text = sideVisible ? "Ocultar" : "Ferramentas";
            btnToggleSide.BackColor = sideVisible ? Branding.Red : Color.FromArgb(32, 36, 44);
            btnToggleSide.FlatAppearance.BorderSize = sideVisible ? 0 : 1;
            if (!sideVisible)
            {
                screenHasFocus = true;
                screenBox.Focus();
            }
        }

        public void SetFullscreen(bool fs)
        {
            if (isFullscreen == fs) return;
            isFullscreen = fs;
            btnFullscreen.Text = isFullscreen ? "Sair Tela Cheia" : "Tela Cheia";
            btnFullscreen.BackColor = isFullscreen ? Branding.Red : Color.FromArgb(32, 36, 44);
            btnFullscreen.FlatAppearance.BorderSize = isFullscreen ? 0 : 1;
            if (onFullscreenChanged != null) onFullscreenChanged(isFullscreen);
        }

        private void ToggleFullscreen()
        {
            SetFullscreen(!isFullscreen);
            screenBox.Focus();
        }

        private void SaveCurrentSnapshot()
        {
            if (screenBox.GetImageSize().IsEmpty)
            {
                MessageBox.Show("Aguarde a tela aparecer antes de salvar o print.", "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            using (SaveFileDialog sfd = new SaveFileDialog())
            {
                sfd.FileName = MachineName + "-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".png";
                sfd.Filter = "Imagem PNG (*.png)|*.png|Imagem JPEG (*.jpg)|*.jpg";
                if (sfd.ShowDialog() == DialogResult.OK)
                {
                    ImageFormat fmt = sfd.FileName.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase)
                        ? ImageFormat.Jpeg
                        : ImageFormat.Png;
                    screenBox.SaveImageCopy(sfd.FileName, fmt);
                }
            }
        }

        private void SendSessionConfig()
        {
            sendWs(new Dictionary<string, object> {
                { "type", "admin:session_config" },
                { "machineId", MachineId },
                { "monitorIndex", activeMonitorIndex },
                { "quality", activeQuality }
            });
        }

        private Button MakeToolButton(string text, Color bg, Color border)
        {
            Button b = new Button();
            b.UseMnemonic = false;
            b.Text = text;
            b.BackColor = bg;
            b.ForeColor = Color.White;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = border == Color.Empty ? 0 : 1;
            if (border != Color.Empty) b.FlatAppearance.BorderColor = border;
            b.FlatAppearance.MouseOverBackColor = (bg == Branding.Danger || bg == Branding.Emerald || bg == Branding.Green) ? bg : Color.FromArgb(46, 51, 62);
            b.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            b.AutoSize = true;
            b.Height = 30;
            b.Margin = new Padding(0, 0, 8, 0);
            b.Padding = new Padding(10, 0, 10, 0);
            b.Cursor = Cursors.Hand;
            b.UseVisualStyleBackColor = false;
            return b;
        }

        private void BuildSideTools()
        {
            Panel drawerHeader = new Panel();
            drawerHeader.Dock = DockStyle.Top;
            drawerHeader.Height = 42;
            drawerHeader.BackColor = Color.FromArgb(28, 32, 39);

            Label lblDrawerTitle = new Label();
            lblDrawerTitle.UseMnemonic = false;
            lblDrawerTitle.Text = "Ferramentas Remotas";
            lblDrawerTitle.ForeColor = Color.White;
            lblDrawerTitle.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblDrawerTitle.AutoSize = true;
            lblDrawerTitle.Location = new Point(14, 12);
            drawerHeader.Controls.Add(lblDrawerTitle);

            Button btnCloseDrawer = new Button();
            btnCloseDrawer.Text = "✕";
            btnCloseDrawer.Width = 34;
            btnCloseDrawer.Height = 28;
            btnCloseDrawer.Location = new Point(380, 7);
            btnCloseDrawer.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            Branding.StyleButton(btnCloseDrawer, Color.FromArgb(43, 47, 56), Color.White, false);
            btnCloseDrawer.Click += delegate { ToggleSideTools(); };
            drawerHeader.Controls.Add(btnCloseDrawer);

            TabControl tabs = new TabControl();
            tabs.Dock = DockStyle.Fill;
            tabs.Font = new Font("Segoe UI", 9f);
            tabs.Padding = new Point(10, 4);

            // Tab 1: Arquivos
            TabPage tpFiles = new TabPage("Arquivos");
            tpFiles.BackColor = Branding.CardBg;
            tpFiles.Enter += delegate { screenHasFocus = false; };
            Panel fileTop = new Panel();
            fileTop.Dock = DockStyle.Top;
            fileTop.Height = 76;
            fileTop.BackColor = Branding.SidebarBg;
            fileTop.Padding = new Padding(8, 6, 8, 6);

            pnlDrives = new FlowLayoutPanel();
            pnlDrives.Dock = DockStyle.Top;
            pnlDrives.Height = 28;
            fileTop.Controls.Add(pnlDrives);

            Panel pathRow = new Panel();
            pathRow.Dock = DockStyle.Bottom;
            pathRow.Height = 30;
            txtCurrentPath = new TextBox();
            txtCurrentPath.Dock = DockStyle.Fill;
            txtCurrentPath.Font = new Font("Segoe UI", 9f);
            txtCurrentPath.BackColor = Branding.InputBg;
            txtCurrentPath.ForeColor = Branding.TextPrimary;
            txtCurrentPath.KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter)
                {
                    e.SuppressKeyPress = true;
                    RequestFsList(txtCurrentPath.Text.Trim());
                }
            };
            Button btnGo = new Button();
            btnGo.Text = "Ir";
            btnGo.Width = 42;
            btnGo.Dock = DockStyle.Right;
            btnGo.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnGo, Branding.Emerald, Color.White, false);
            btnGo.Click += delegate { RequestFsList(txtCurrentPath.Text.Trim()); };
            Button btnUp = new Button();
            btnUp.Text = "Subir";
            btnUp.Width = 56;
            btnUp.Dock = DockStyle.Right;
            btnUp.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnUp, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnUp.Click += delegate
            {
                try
                {
                    if (!string.IsNullOrEmpty(currentPath) && currentPath.TrimEnd('\\', '/').Length > 2)
                    {
                        DirectoryInfo parent = Directory.GetParent(currentPath.TrimEnd('\\', '/'));
                        RequestFsList(parent != null ? parent.FullName : "");
                    }
                    else
                    {
                        RequestFsList("");
                    }
                }
                catch { RequestFsList(""); }
            };
            pathRow.Controls.Add(txtCurrentPath);
            pathRow.Controls.Add(btnGo);
            pathRow.Controls.Add(btnUp);
            fileTop.Controls.Add(pathRow);

            Panel fileActions = new Panel();
            fileActions.Dock = DockStyle.Bottom;
            fileActions.Height = 44;
            fileActions.BackColor = Branding.SidebarBg;
            fileActions.Padding = new Padding(8, 6, 8, 6);
            FlowLayoutPanel fileBtnFlow = new FlowLayoutPanel();
            fileBtnFlow.Dock = DockStyle.Fill;
            Button btnDl = new Button(); btnDl.Text = "Baixar"; btnDl.Height = 28; btnDl.AutoSize = true; btnDl.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnDl, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnDl.Click += delegate { DownloadSelectedFile(); };
            Button btnUl = new Button(); btnUl.Text = "Enviar PC"; btnUl.Height = 28; btnUl.AutoSize = true; btnUl.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnUl, Branding.Emerald, Color.White, false);
            btnUl.Click += delegate { UploadFileToRemote(); };
            Button btnMk = new Button(); btnMk.Text = "Nova Pasta"; btnMk.Height = 28; btnMk.AutoSize = true; btnMk.Font = new Font("Segoe UI", 8.5f);
            Branding.StyleButton(btnMk, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnMk.Click += delegate { CreateRemoteFolder(); };
            Button btnOpen = new Button(); btnOpen.Text = "Abrir Lá"; btnOpen.Height = 28; btnOpen.AutoSize = true; btnOpen.Font = new Font("Segoe UI", 8.5f);
            Branding.StyleButton(btnOpen, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnOpen.Click += delegate { OpenSelectedRemote(); };
            Button btnDel = new Button(); btnDel.Text = "Excluir"; btnDel.Height = 28; btnDel.AutoSize = true; btnDel.Font = new Font("Segoe UI", 8.5f);
            Branding.StyleButton(btnDel, Branding.SurfaceBg, Color.FromArgb(248, 113, 113), true);
            btnDel.Click += delegate { DeleteSelectedRemote(); };
            fileBtnFlow.Controls.Add(btnDl);
            fileBtnFlow.Controls.Add(btnUl);
            fileBtnFlow.Controls.Add(btnMk);
            fileBtnFlow.Controls.Add(btnOpen);
            fileBtnFlow.Controls.Add(btnDel);
            fileActions.Controls.Add(fileBtnFlow);

            lvFiles = new ListView();
            lvFiles.Dock = DockStyle.Fill;
            lvFiles.View = View.Details;
            lvFiles.FullRowSelect = true;
            lvFiles.BorderStyle = BorderStyle.None;
            lvFiles.BackColor = Branding.CardBg;
            lvFiles.ForeColor = Branding.TextPrimary;
            lvFiles.Font = new Font("Segoe UI", 9f);
            lvFiles.Columns.Add("Nome", 230);
            lvFiles.Columns.Add("Tipo", 70);
            lvFiles.Columns.Add("Tamanho", 90);
            lvFiles.DoubleClick += delegate
            {
                if (lvFiles.SelectedItems.Count > 0)
                {
                    ListViewItem item = lvFiles.SelectedItems[0];
                    string p = Convert.ToString(item.Tag);
                    if (item.SubItems[1].Text == "Pasta") RequestFsList(p);
                    else DownloadSelectedFile();
                }
            };

            tpFiles.Controls.Add(lvFiles);
            tpFiles.Controls.Add(fileTop);
            tpFiles.Controls.Add(fileActions);
            tabs.TabPages.Add(tpFiles);

            // Tab 2: Terminal
            TabPage tpTerm = new TabPage("Terminal");
            tpTerm.BackColor = Color.FromArgb(17, 19, 24);
            tpTerm.Enter += delegate { screenHasFocus = false; };
            Panel termBottom = new Panel();
            termBottom.Dock = DockStyle.Bottom;
            termBottom.Height = 36;
            termBottom.Padding = new Padding(6, 4, 6, 4);
            termBottom.BackColor = Color.FromArgb(24, 27, 33);
            txtTermCmd = new TextBox();
            txtTermCmd.Dock = DockStyle.Fill;
            txtTermCmd.Font = new Font("Consolas", 9.5f);
            txtTermCmd.BackColor = Branding.InputBg;
            txtTermCmd.ForeColor = Branding.TextPrimary;
            Branding.SetPlaceholder(txtTermCmd, "Digite um comando PowerShell...");
            txtTermCmd.Enter += delegate { screenHasFocus = false; };
            txtTermCmd.KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter)
                {
                    e.SuppressKeyPress = true;
                    RunRemoteTerminal();
                }
            };
            Button btnRunCmd = new Button();
            btnRunCmd.Text = "Executar";
            btnRunCmd.Width = 86;
            btnRunCmd.Dock = DockStyle.Right;
            btnRunCmd.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnRunCmd, Branding.Red, Color.White, false);
            btnRunCmd.Click += delegate { RunRemoteTerminal(); };
            termBottom.Controls.Add(txtTermCmd);
            termBottom.Controls.Add(btnRunCmd);

            txtTermOut = new TextBox();
            txtTermOut.Dock = DockStyle.Fill;
            txtTermOut.Multiline = true;
            txtTermOut.ReadOnly = true;
            txtTermOut.BorderStyle = BorderStyle.None;
            txtTermOut.ScrollBars = ScrollBars.Vertical;
            txtTermOut.BackColor = Color.FromArgb(17, 19, 24);
            txtTermOut.ForeColor = Color.FromArgb(229, 231, 235);
            txtTermOut.Font = new Font("Consolas", 8.5f);
            txtTermOut.Text = "Terminal PowerShell remoto pronto. Digite um comando abaixo.";
            tpTerm.Controls.Add(txtTermOut);
            tpTerm.Controls.Add(termBottom);
            tabs.TabPages.Add(tpTerm);

            // Tab 3: Processos
            TabPage tpProc = new TabPage("Processos");
            tpProc.BackColor = Branding.CardBg;
            tpProc.Enter += delegate { screenHasFocus = false; };
            Panel procTop = new Panel();
            procTop.Dock = DockStyle.Top;
            procTop.Height = 42;
            procTop.BackColor = Branding.SidebarBg;
            procTop.Padding = new Padding(8, 6, 8, 6);
            Button btnProcRef = new Button(); btnProcRef.Text = "Atualizar Lista"; btnProcRef.Width = 125; btnProcRef.Dock = DockStyle.Left;
            btnProcRef.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnProcRef, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnProcRef.Click += delegate { RequestProcesses(); };
            Button btnProcKill = new Button(); btnProcKill.Text = "Encerrar Processo"; btnProcKill.Width = 145; btnProcKill.Dock = DockStyle.Right;
            btnProcKill.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnProcKill, Branding.Danger, Color.White, false);
            btnProcKill.Click += delegate { KillSelectedProcess(); };
            procTop.Controls.Add(btnProcRef);
            procTop.Controls.Add(btnProcKill);

            dgvProcs = new DataGridView();
            dgvProcs.Dock = DockStyle.Fill;
            dgvProcs.ReadOnly = true;
            dgvProcs.AllowUserToAddRows = false;
            dgvProcs.MultiSelect = false;
            dgvProcs.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            Branding.StyleDataGrid(dgvProcs);
            dgvProcs.Columns.Add("pid", "PID");
            dgvProcs.Columns.Add("name", "Processo");
            dgvProcs.Columns.Add("mem", "Mem MB");
            dgvProcs.Columns["pid"].FillWeight = 22;
            dgvProcs.Columns["mem"].FillWeight = 23;
            tpProc.Controls.Add(dgvProcs);
            tpProc.Controls.Add(procTop);
            tabs.TabPages.Add(tpProc);

            // Tab 4: Clipboard & Apps
            TabPage tpClip = new TabPage("Apps & Texto");
            tpClip.BackColor = Branding.CardBg;
            tpClip.Enter += delegate { screenHasFocus = false; };
            Panel clipPanel = new Panel();
            clipPanel.Dock = DockStyle.Fill;
            clipPanel.Padding = new Padding(14);

            Label lblClip = new Label();
            lblClip.UseMnemonic = false;
            lblClip.Text = "Área de Transferência do PC Remoto:";
            lblClip.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblClip.ForeColor = Branding.Dark;
            lblClip.AutoSize = true;
            lblClip.Location = new Point(14, 14);
            clipPanel.Controls.Add(lblClip);

            txtClipboard = new TextBox();
            txtClipboard.Multiline = true;
            txtClipboard.Location = new Point(14, 40);
            txtClipboard.Width = 390;
            txtClipboard.Height = 140;
            txtClipboard.Font = new Font("Segoe UI", 9f);
            txtClipboard.BackColor = Branding.InputBg;
            txtClipboard.ForeColor = Branding.TextPrimary;
            txtClipboard.Enter += delegate { screenHasFocus = false; };
            clipPanel.Controls.Add(txtClipboard);

            Button btnSendClip = new Button();
            btnSendClip.Text = "Enviar Texto para PC";
            btnSendClip.Location = new Point(14, 190);
            btnSendClip.Width = 190;
            btnSendClip.Height = 34;
            btnSendClip.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnSendClip, Branding.Emerald, Color.White, false);
            btnSendClip.Click += delegate
            {
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:input" },
                    { "machineId", MachineId },
                    { "event", new Dictionary<string, object> { { "type", "clipboard_set" }, { "text", txtClipboard.Text } } }
                });
            };
            clipPanel.Controls.Add(btnSendClip);

            Button btnGetClip = new Button();
            btnGetClip.Text = "Ler Clipboard Remoto";
            btnGetClip.Location = new Point(214, 190);
            btnGetClip.Width = 190;
            btnGetClip.Height = 34;
            btnGetClip.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnGetClip, Branding.SurfaceBg, Branding.TextPrimary, true);
            btnGetClip.Click += delegate
            {
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:input" },
                    { "machineId", MachineId },
                    { "event", new Dictionary<string, object> { { "type", "clipboard_get" } } }
                });
            };
            clipPanel.Controls.Add(btnGetClip);

            Label lblCustomApp = new Label();
            lblCustomApp.UseMnemonic = false;
            lblCustomApp.Text = "Abrir Programa ou Site no PC Remoto:";
            lblCustomApp.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblCustomApp.ForeColor = Branding.Dark;
            lblCustomApp.AutoSize = true;
            lblCustomApp.Location = new Point(14, 246);
            clipPanel.Controls.Add(lblCustomApp);

            TextBox txtCustomCmd = new TextBox();
            txtCustomCmd.Location = new Point(14, 272);
            txtCustomCmd.Width = 294;
            txtCustomCmd.Font = new Font("Segoe UI", 9f);
            txtCustomCmd.BackColor = Branding.InputBg;
            txtCustomCmd.ForeColor = Branding.TextPrimary;
            Branding.SetPlaceholder(txtCustomCmd, "Ex.: calc, notepad ou https://...");
            txtCustomCmd.Enter += delegate { screenHasFocus = false; };
            clipPanel.Controls.Add(txtCustomCmd);

            Button btnOpenCustom = new Button();
            btnOpenCustom.Text = "Abrir";
            btnOpenCustom.Location = new Point(316, 270);
            btnOpenCustom.Width = 88;
            btnOpenCustom.Height = 28;
            btnOpenCustom.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Branding.StyleButton(btnOpenCustom, Branding.Red, Color.White, false);
            btnOpenCustom.Click += delegate
            {
                if (!string.IsNullOrWhiteSpace(txtCustomCmd.Text))
                {
                    SendLaunch("custom", txtCustomCmd.Text.Trim());
                }
            };
            clipPanel.Controls.Add(btnOpenCustom);

            tpClip.Controls.Add(clipPanel);
            tabs.TabPages.Add(tpClip);

            sidePanel.Controls.Add(tabs);
            sidePanel.Controls.Add(drawerHeader);
        }

        private void PopulateMonitors()
        {
            monitorMenu.Items.Clear();
            if (monitors.Count == 0)
            {
                ToolStripMenuItem mi = new ToolStripMenuItem("Monitor 1");
                mi.Checked = true;
                mi.Click += delegate
                {
                    activeMonitorIndex = 0;
                    canvasSynced = false;
                    lock (frameLock) { pendingFrames.Clear(); }
                    btnMonitorPicker.Text = "Monitor 1 ▾";
                    PopulateMonitors();
                    SendSessionConfig();
                };
                monitorMenu.Items.Add(mi);
                btnMonitorPicker.Text = "Monitor 1 ▾";
                return;
            }
            for (int i = 0; i < monitors.Count; i++)
            {
                int capIdx = i;
                int w = JsonHelper.GetInt(monitors[i], "width", 1920);
                int h = JsonHelper.GetInt(monitors[i], "height", 1080);
                string label = "Monitor " + (i + 1) + " (" + w + "x" + h + ")";
                ToolStripMenuItem mi = new ToolStripMenuItem(label);
                mi.Checked = (i == activeMonitorIndex);
                mi.Click += delegate
                {
                    activeMonitorIndex = capIdx;
                    canvasSynced = false;
                    lock (frameLock) { pendingFrames.Clear(); }
                    btnMonitorPicker.Text = label + " ▾";
                    foreach (ToolStripItem item in monitorMenu.Items)
                    {
                        ToolStripMenuItem mItem = item as ToolStripMenuItem;
                        if (mItem != null) mItem.Checked = (mItem == mi);
                    }
                    SendSessionConfig();
                };
                monitorMenu.Items.Add(mi);
                if (i == activeMonitorIndex)
                {
                    btnMonitorPicker.Text = label + " ▾";
                }
            }
        }

        public void SyncLockState(bool locked)
        {
            if (isLocked == locked) return;
            isLocked = locked;
            if (btnLockToggle != null && !btnLockToggle.IsDisposed)
            {
                UpdateLockButton();
            }
        }

        private void UpdateLockButton()
        {
            btnLockToggle.Text = isLocked ? "Desbloquear PC" : "Bloquear PC";
            btnLockToggle.BackColor = isLocked ? Branding.Emerald : Branding.Danger;
        }

        private void SendAction(string action)
        {
            sendWs(new Dictionary<string, object> {
                { "type", "admin:batch_action" },
                { "machineIds", new string[] { MachineId } },
                { "action", action }
            });
        }

        private void SendCombo(string combo)
        {
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> { { "type", "special_key" }, { "combo", combo } } }
            });
        }

        private void SendLaunch(string app, string command)
        {
            Dictionary<string, object> ev = new Dictionary<string, object> {
                { "type", "launch_app" },
                { "app", app }
            };
            if (!string.IsNullOrEmpty(command)) ev["command"] = command;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", ev }
            });
        }

        private bool TryMapScreenPoint(int clientX, int clientY, out double normX, out double normY)
        {
            normX = 0;
            normY = 0;
            Size imgSize = screenBox.GetImageSize();
            if (imgSize.IsEmpty || screenBox.ClientSize.Width <= 0 || screenBox.ClientSize.Height <= 0) return false;

            RectangleF dest = DoubleBufferedPictureBox.ComputeImageRenderRect(screenBox.ClientSize, imgSize);
            if (dest.IsEmpty || dest.Width <= 0 || dest.Height <= 0) return false;

            double nx = (clientX - dest.X) / (double)dest.Width;
            double ny = (clientY - dest.Y) / (double)dest.Height;
            normX = Math.Max(0.0, Math.Min(1.0, nx));
            normY = Math.Max(0.0, Math.Min(1.0, ny));
            return true;
        }

        private string MapMouseButton(MouseButtons btn)
        {
            if (btn == MouseButtons.Right) return "right";
            if (btn == MouseButtons.Middle) return "middle";
            return "left";
        }

        private void OnScreenMouseDown(object sender, MouseEventArgs e)
        {
            if (!cornerHudRect.IsEmpty && cornerHudRect.Contains(e.Location))
            {
                TriggerRemoteConnectionAnimation();
                return;
            }
            screenHasFocus = true;
            screenBox.Focus();
            double nx, ny;
            if (!TryMapScreenPoint(e.X, e.Y, out nx, out ny)) return;
            lastNormX = nx;
            lastNormY = ny;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> {
                    { "type", "mousedown" }, { "x", nx }, { "y", ny }, { "button", MapMouseButton(e.Button) }, { "monitorIndex", activeMonitorIndex }
                } }
            });
        }

        private void OnScreenMouseUp(object sender, MouseEventArgs e)
        {
            if (!cornerHudRect.IsEmpty && cornerHudRect.Contains(e.Location)) return;
            double nx, ny;
            if (!TryMapScreenPoint(e.X, e.Y, out nx, out ny)) return;
            lastNormX = nx;
            lastNormY = ny;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> {
                    { "type", "mouseup" }, { "x", nx }, { "y", ny }, { "button", MapMouseButton(e.Button) }, { "monitorIndex", activeMonitorIndex }
                } }
            });
        }

        private void OnScreenMouseMove(object sender, MouseEventArgs e)
        {
            long nowTs = Stopwatch.GetTimestamp();
            double elapsedMs = (nowTs - lastMoveTs) * 1000.0 / Stopwatch.Frequency;
            if (lastMoveTs != 0 && elapsedMs < 18.0) return;
            double nx, ny;
            if (!TryMapScreenPoint(e.X, e.Y, out nx, out ny)) return;
            if (Math.Abs(nx - lastSentMoveX) < 0.00025 && Math.Abs(ny - lastSentMoveY) < 0.00025) return;
            lastMoveTs = nowTs;
            lastNormX = nx;
            lastNormY = ny;
            lastSentMoveX = nx;
            lastSentMoveY = ny;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> {
                    { "type", "mousemove" }, { "x", nx }, { "y", ny }, { "monitorIndex", activeMonitorIndex }
                } }
            });
        }

        private void OnScreenMouseWheel(object sender, MouseEventArgs e)
        {
            double nx = lastNormX;
            double ny = lastNormY;
            double mx, my;
            if (TryMapScreenPoint(e.X, e.Y, out mx, out my))
            {
                nx = mx;
                ny = my;
            }
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> {
                    { "type", "wheel" }, { "deltaY", -e.Delta }, { "x", nx }, { "y", ny }, { "monitorIndex", activeMonitorIndex }
                } }
            });
        }

        public bool HandleRemoteKeyDown(KeyEventArgs e)
        {
            if (!screenHasFocus) return false;
            if (isFullscreen && e.KeyCode == Keys.Escape && !e.Control && !e.Alt && !e.Shift)
            {
                SetFullscreen(false);
                return true;
            }
            string special = MapSpecialKey(e.KeyCode);
            if (special != null)
            {
                e.SuppressKeyPress = true;
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:input" },
                    { "machineId", MachineId },
                    { "event", new Dictionary<string, object> {
                        { "type", "keydown" },
                        { "key", special },
                        { "code", "" },
                        { "ctrl", e.Control },
                        { "alt", e.Alt },
                        { "shift", e.Shift },
                        { "meta", false }
                    } }
                });
                return true;
            }
            if (e.Control && !e.Alt && e.KeyCode >= Keys.A && e.KeyCode <= Keys.Z)
            {
                e.SuppressKeyPress = true;
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:input" },
                    { "machineId", MachineId },
                    { "event", new Dictionary<string, object> {
                        { "type", "keydown" },
                        { "key", e.KeyCode.ToString().ToLower() },
                        { "code", "" },
                        { "ctrl", true },
                        { "alt", e.Alt },
                        { "shift", e.Shift },
                        { "meta", false }
                    } }
                });
                return true;
            }
            return false;
        }

        public bool HandleRemoteKeyPress(KeyPressEventArgs e)
        {
            if (!screenHasFocus) return false;
            if (char.IsControl(e.KeyChar)) return false;
            e.Handled = true;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:input" },
                { "machineId", MachineId },
                { "event", new Dictionary<string, object> {
                    { "type", "keydown" },
                    { "key", e.KeyChar.ToString() },
                    { "code", "" },
                    { "ctrl", false },
                    { "alt", false },
                    { "shift", false },
                    { "meta", false }
                } }
            });
            return true;
        }

        private string MapSpecialKey(Keys k)
        {
            switch (k)
            {
                case Keys.Enter: return "Enter";
                case Keys.Back: return "Backspace";
                case Keys.Tab: return "Tab";
                case Keys.Escape: return "Escape";
                case Keys.Delete: return "Delete";
                case Keys.Up: return "ArrowUp";
                case Keys.Down: return "ArrowDown";
                case Keys.Left: return "ArrowLeft";
                case Keys.Right: return "ArrowRight";
                case Keys.Home: return "Home";
                case Keys.End: return "End";
                case Keys.PageUp: return "PageUp";
                case Keys.PageDown: return "PageDown";
                case Keys.Insert: return "Insert";
                case Keys.F1: return "F1";
                case Keys.F2: return "F2";
                case Keys.F3: return "F3";
                case Keys.F4: return "F4";
                case Keys.F5: return "F5";
                case Keys.F6: return "F6";
                case Keys.F7: return "F7";
                case Keys.F8: return "F8";
                case Keys.F9: return "F9";
                case Keys.F10: return "F10";
                case Keys.F11: return "F11";
                case Keys.F12: return "F12";
                default: return null;
            }
        }

        private void RequestFsList(string path)
        {
            sendWs(new Dictionary<string, object> {
                { "type", "admin:fs_list" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "path", path }
            });
        }

        private void DownloadSelectedFile()
        {
            if (lvFiles.SelectedItems.Count == 0) return;
            ListViewItem item = lvFiles.SelectedItems[0];
            if (item.SubItems[1].Text == "Pasta") return;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:fs_download" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "path", Convert.ToString(item.Tag) }
            });
        }

        private void UploadFileToRemote()
        {
            if (string.IsNullOrEmpty(currentPath))
            {
                MessageBox.Show("Abra uma pasta de destino antes de enviar um arquivo.", "Arquivos", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            using (OpenFileDialog ofd = new OpenFileDialog())
            {
                if (ofd.ShowDialog() != DialogResult.OK) return;
                byte[] data = File.ReadAllBytes(ofd.FileName);
                if (data.Length > 20 * 1024 * 1024)
                {
                    MessageBox.Show("Limite máximo de 20 MB por envio.", "Arquivos", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                sendWs(new Dictionary<string, object> {
                    { "type", "admin:fs_upload" },
                    { "requestId", Guid.NewGuid().ToString() },
                    { "machineId", MachineId },
                    { "dirPath", currentPath },
                    { "fileName", Path.GetFileName(ofd.FileName) },
                    { "dataBase64", Convert.ToBase64String(data) }
                });
            }
        }

        private void CreateRemoteFolder()
        {
            if (string.IsNullOrEmpty(currentPath)) return;
            string name = PromptDialog.Show("Nova Pasta", "Nome da nova pasta em " + currentPath + ":", "");
            if (string.IsNullOrWhiteSpace(name)) return;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:fs_mkdir" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "path", Path.Combine(currentPath, name.Trim()) }
            });
        }

        private void OpenSelectedRemote()
        {
            if (lvFiles.SelectedItems.Count == 0) return;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:fs_open" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "path", Convert.ToString(lvFiles.SelectedItems[0].Tag) }
            });
        }

        private void DeleteSelectedRemote()
        {
            if (lvFiles.SelectedItems.Count == 0) return;
            string p = Convert.ToString(lvFiles.SelectedItems[0].Tag);
            if (MessageBox.Show("Excluir permanentemente:\n" + p + "?", "Confirmar Exclusão", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:fs_delete" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "path", p }
            });
        }

        private void RunRemoteTerminal()
        {
            string cmd = txtTermCmd.Text.Trim();
            if (string.IsNullOrEmpty(cmd)) return;
            txtTermOut.AppendText("\r\n> " + cmd + "\r\n");
            txtTermCmd.Clear();
            sendWs(new Dictionary<string, object> {
                { "type", "admin:exec" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "command", cmd }
            });
        }

        private void RequestProcesses()
        {
            sendWs(new Dictionary<string, object> {
                { "type", "admin:processes_list" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId }
            });
        }

        private void KillSelectedProcess()
        {
            if (dgvProcs.SelectedRows.Count == 0) return;
            int pid;
            if (!int.TryParse(Convert.ToString(dgvProcs.SelectedRows[0].Cells["pid"].Value), out pid)) return;
            string name = Convert.ToString(dgvProcs.SelectedRows[0].Cells["name"].Value);
            if (MessageBox.Show("Encerrar processo " + name + " (PID " + pid + ")?", "Processos", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
            sendWs(new Dictionary<string, object> {
                { "type", "admin:process_kill" },
                { "requestId", Guid.NewGuid().ToString() },
                { "machineId", MachineId },
                { "pid", pid }
            });
        }

        public void HandleWsEvent(string type, Dictionary<string, object> msg)
        {
            if (type == "session:consent_pending" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                waitingConsent = true;
                overlayErrorText = "";
                lblStatus.ForeColor = Color.FromArgb(251, 191, 36);
                lblStatus.Text = "● Aguardando permissão do usuário...";
                screenBox.Invalidate();
            }
            else if (type == "session:started" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                waitingConsent = false;
                overlayErrorText = "";
                lblStatus.ForeColor = Color.FromArgb(251, 191, 36);
                lblStatus.Text = "● Conectado • aguardando vídeo";
                screenBox.Invalidate();
            }
            else if (type == "session:error" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                waitingConsent = false;
                string err = JsonHelper.GetStr(msg, "error", "Erro na sessão remota.");
                overlayErrorText = err;
                lblStatus.ForeColor = Color.FromArgb(248, 113, 113);
                lblStatus.Text = "● " + err;
                screenBox.Invalidate();
            }
            else if (type == "session:ended" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                waitingConsent = false;
                string reason = JsonHelper.GetStr(msg, "reason", "Estação desconectada.");
                overlayErrorText = reason;
                lblStatus.ForeColor = Color.FromArgb(248, 113, 113);
                lblStatus.Text = "● " + reason;
                screenBox.Invalidate();
            }
            else if (type == "session:frame")
            {
                Dictionary<string, object> frame = msg.ContainsKey("frame") ? (msg["frame"] as Dictionary<string, object>) : null;
                if (frame == null) frame = msg;
                if (JsonHelper.GetStr(frame, "machineId", "") != MachineId) return;

                string dataUrl = JsonHelper.GetStr(frame, "dataUrl", "");
                int fw = JsonHelper.GetInt(frame, "width", 0);
                int fh = JsonHelper.GetInt(frame, "height", 0);
                EnqueueFrame(dataUrl, fw, fh);
            }
            else if (type == "session:clipboard" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                txtClipboard.Text = JsonHelper.GetStr(msg, "text", "");
            }
            else if (type == "session:fs_list_result" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                currentPath = JsonHelper.GetStr(msg, "currentPath", "");
                txtCurrentPath.Text = currentPath;
                pnlDrives.Controls.Clear();
                foreach (string d in JsonHelper.GetStringList(msg, "drives"))
                {
                    Button db = new Button();
                    db.Text = d;
                    db.AutoSize = true;
                    db.Height = 24;
                    db.Font = new Font("Segoe UI", 8f, FontStyle.Bold);
                    Branding.StyleButton(db, Branding.SurfaceBg, Branding.TextPrimary, true);
                    string capDrive = d;
                    db.Click += delegate { RequestFsList(capDrive); };
                    pnlDrives.Controls.Add(db);
                }
                lvFiles.Items.Clear();
                foreach (Dictionary<string, object> ent in JsonHelper.GetList(msg, "entries"))
                {
                    bool isDir = JsonHelper.GetBool(ent, "isDirectory", false);
                    long sz = JsonHelper.GetLong(ent, "size", 0);
                    ListViewItem lvi = new ListViewItem(JsonHelper.GetStr(ent, "name", ""));
                    lvi.SubItems.Add(isDir ? "Pasta" : "Arquivo");
                    lvi.SubItems.Add(isDir ? "-" : ((sz >= 1048576) ? (sz / 1048576.0).ToString("0.0") + " MB" : (sz / 1024.0).ToString("0") + " KB"));
                    lvi.Tag = JsonHelper.GetStr(ent, "path", "");
                    lvFiles.Items.Add(lvi);
                }
            }
            else if (type == "session:fs_download_result" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                string err = JsonHelper.GetStr(msg, "error", "");
                if (!string.IsNullOrEmpty(err))
                {
                    MessageBox.Show(err, "Erro ao Baixar", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                byte[] fileBytes = JsonHelper.DecodeDataUrlBytes(JsonHelper.GetStr(msg, "dataBase64", ""));
                if (fileBytes == null)
                {
                    MessageBox.Show("Arquivo vazio retornado pelo agente.", "Erro ao Baixar", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                using (SaveFileDialog sfd = new SaveFileDialog())
                {
                    sfd.FileName = JsonHelper.GetStr(msg, "fileName", "arquivo.bin");
                    if (sfd.ShowDialog() == DialogResult.OK)
                    {
                        File.WriteAllBytes(sfd.FileName, fileBytes);
                    }
                }
            }
            else if (type == "session:fs_action_result" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                if (!JsonHelper.GetBool(msg, "ok", true))
                {
                    MessageBox.Show(JsonHelper.GetStr(msg, "error", "Falha na operação."), "Arquivos", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                else if (!string.IsNullOrEmpty(currentPath))
                {
                    RequestFsList(currentPath);
                }
            }
            else if (type == "session:exec_result" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                string stdout = JsonHelper.GetStr(msg, "stdout", "");
                string stderr = JsonHelper.GetStr(msg, "stderr", "");
                if (!string.IsNullOrEmpty(stdout)) txtTermOut.AppendText(stdout.Replace("\n", "\r\n"));
                if (!string.IsNullOrEmpty(stderr)) txtTermOut.AppendText("\r\n[ERR] " + stderr.Replace("\n", "\r\n"));
            }
            else if (type == "session:processes_result" && JsonHelper.GetStr(msg, "machineId", "") == MachineId)
            {
                dgvProcs.Rows.Clear();
                foreach (Dictionary<string, object> p in JsonHelper.GetList(msg, "processes"))
                {
                    dgvProcs.Rows.Add(
                        JsonHelper.GetInt(p, "pid", 0),
                        JsonHelper.GetStr(p, "name", ""),
                        JsonHelper.GetDouble(p, "memoryMb", 0).ToString("0.0")
                    );
                }
            }
        }
    }

    internal static class PromptDialog
    {
        public static string Show(string title, string label, string initialValue)
        {
            using (Form f = new Form())
            {
                f.Text = title;
                f.Width = 420;
                f.Height = 165;
                f.StartPosition = FormStartPosition.CenterParent;
                f.FormBorderStyle = FormBorderStyle.FixedDialog;
                f.MaximizeBox = false;
                f.MinimizeBox = false;
                f.BackColor = Branding.CardBg;
                f.ForeColor = Branding.TextPrimary;

                Label lbl = new Label(); lbl.Text = label; lbl.AutoSize = true; lbl.Location = new Point(14, 14);
                TextBox tb = new TextBox(); tb.Text = initialValue ?? ""; tb.BackColor = Branding.InputBg; tb.ForeColor = Branding.TextPrimary; tb.Location = new Point(14, 38); tb.Width = 376;
                Button ok = new Button(); ok.Text = "OK"; Branding.StyleButton(ok, Branding.Emerald, Color.White, false); ok.DialogResult = DialogResult.OK; ok.Location = new Point(220, 78); ok.Width = 80;
                Button cancel = new Button(); cancel.Text = "Cancelar"; Branding.StyleButton(cancel, Branding.SurfaceBg, Branding.TextPrimary, true); cancel.DialogResult = DialogResult.Cancel; cancel.Location = new Point(310, 78); cancel.Width = 80;

                f.Controls.Add(lbl); f.Controls.Add(tb); f.Controls.Add(ok); f.Controls.Add(cancel);
                f.AcceptButton = ok; f.CancelButton = cancel;
                return f.ShowDialog() == DialogResult.OK ? tb.Text : null;
            }
        }
    }

    public class MainDesktopForm : Form
    {
        private ApiClient api;
        private ClientWebSocket ws;
        private CancellationTokenSource wsCts;
        private System.Windows.Forms.Timer autoRefreshTimer;
        private bool isRefreshingSilent = false;

        // Prioritized single-worker WebSocket send queue (input/control ahead of frame_ack)
        private readonly object wsQueueLock = new object();
        private readonly Queue<Dictionary<string, object>> wsHighQueue = new Queue<Dictionary<string, object>>();
        private readonly Queue<Dictionary<string, object>> wsNormalQueue = new Queue<Dictionary<string, object>>();
        private readonly AutoResetEvent wsSendSignal = new AutoResetEvent(false);
        private Thread wsSendWorker;
        private volatile bool wsSendStop = false;

        private bool needsSetup = false;
        private Dictionary<string, object> currentAdmin;
        private List<Dictionary<string, object>> machines = new List<Dictionary<string, object>>();
        private List<Dictionary<string, object>> groups = new List<Dictionary<string, object>>();

        private class MachineCardRefs
        {
            public RoundedPanel Card;
            public DoubleBufferedPictureBox Thumb;
            public Label LblName;
            public Label LblStatus;
            public Label LblAccessId;
            public Label LblMeta;
            public RoundedActionButton BtnLock;
            public RoundedActionButton BtnCtrl;
            public string MachineId;
            public string AccessCode;
            public string DisplayName;
            public bool IsOnline;
            public bool Locked;
            public bool RequireConsent;
            public string LastThumbUpdatedAt = "";
            public List<Dictionary<string, object>> Monitors;
        }

        // Embedded remote session tabs
        private readonly Dictionary<string, RemoteSessionControl> openSessions = new Dictionary<string, RemoteSessionControl>();
        private readonly List<string> openSessionOrder = new List<string>();
        private readonly object openSessionsLock = new object();
        private string activeRemoteMachineId = null;
        private readonly Dictionary<string, DoubleBufferedPictureBox> machineThumbBoxes = new Dictionary<string, DoubleBufferedPictureBox>();
        private readonly Dictionary<string, MachineCardRefs> renderedCards = new Dictionary<string, MachineCardRefs>();
        private string renderedCardsSignature = null;
        private Panel emptyGridOuter = null;
        private RoundedPanel emptyGridCard = null;
        private List<string> lastGroupNames = new List<string>();

        // Fullscreen restoration state
        private bool hostInFullscreen = false;
        private FormBorderStyle savedBorderStyle = FormBorderStyle.Sizable;
        private FormWindowState savedWindowState = FormWindowState.Normal;

        // Auth & splash overlay controls
        private SplashOverlayPanel splashOverlay;
        private Panel pnlAuth;
        private RoundedPanel authCard;
        private RoundedInputBox txtAuthNameBox;
        private Label lblAuthName;
        private RoundedInputBox txtAuthEmailBox;
        private Label lblAuthEmail;
        private RoundedInputBox txtAuthPassBox;
        private Label lblAuthPass;
        private Panel pnlServerEdit;
        private RoundedInputBox txtServerUrlBox;
        private LinkLabel lnkToggleServer;
        private Label lblAuthError;
        private RoundedActionButton btnAuthSubmit;
        private Label lblAuthTitle;
        private Label lblAuthDesc;

        // Main dashboard controls
        private Panel pnlMain;
        private Panel sidebar;
        private Panel header;
        private Panel contentHost;
        private Panel sessionHost;
        private Panel pnlSessionTabs;
        private FlowLayoutPanel flowSessionTabs;

        private Label lblSidebarAdminName;
        private Label lblSidebarAdminEmail;
        private Label lblSidebarOnlineCount;
        private Label lblPageTitle;
        private Label lblPageSubtitle;
        private Label lblHeaderStats;

        private Panel pageGrid;
        private Panel pageInventory;
        private Panel pageNet;
        private Panel pageTeam;
        private Panel pageExe;

        private SidebarNavItem navBtnGrid;
        private SidebarNavItem navBtnInventory;
        private SidebarNavItem navBtnNet;
        private SidebarNavItem navBtnTeam;
        private SidebarNavItem navBtnExe;
        private string activeSection = "grid";

        // Grid filters & actions
        private DoubleBufferedFlowLayoutPanel pnlMachinesGrid;
        private RoundedInputBox txtSearchMachineBox;
        private RoundedInputBox txtDirectIdBox;
        private RoundedActionButton btnDirectConnect;
        private Label lblDirectHint;
        private string statusFilter = "all";
        private Button segBtnAll;
        private Button segBtnOnline;
        private Button segBtnOffline;
        private ComboBox cmbFilterGroup;
        private RoundedActionButton btnRefreshThumbs;
        private RoundedActionButton btnLockBulk;
        private RoundedActionButton btnUnlockBulk;
        private RoundedActionButton btnBroadcastMsg;
        private RoundedActionButton btnConsentToggle;
        private bool askPermissionOnConnect = false;

        // Inventory / Network / Team / Exe
        private DataGridView dgvInventory;
        private DataGridView dgvNetwork;
        private Label lblNetCount;
        private DataGridView dgvAdmins;
        private ComboBox cmbExeGroup;
        private Label lblExeSub;

        public MainDesktopForm(string defaultUrl)
        {
            string saved = Branding.GetSavedServerUrl(defaultUrl);
            api = new ApiClient(saved);

            Text = "vDesk — Acesso Remoto";
            Icon = Branding.LoadAppIcon();
            Width = 1280;
            Height = 800;
            MinimumSize = new Size(1024, 660);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Branding.Bg;
            Font = new Font("Segoe UI", 9.5f);
            KeyPreview = true;

            StartWsSendWorker();
            BuildAuthView();
            BuildMainView();
            ShowStartupSplash();

            autoRefreshTimer = new System.Windows.Forms.Timer();
            autoRefreshTimer.Interval = 10000;
            autoRefreshTimer.Tick += delegate { RefreshMachinesSilentAsync(); };

            KeyDown += OnMainKeyDown;
            KeyPress += OnMainKeyPress;
            Shown += delegate { CheckServerStatus(); };
            FormClosing += delegate
            {
                if (splashOverlay != null && !splashOverlay.IsDisposed) splashOverlay.CompleteNow();
                if (autoRefreshTimer != null) autoRefreshTimer.Stop();
                CloseAllSessions();
                wsSendStop = true;
                try { wsSendSignal.Set(); } catch { }
                CloseWebSocket();
            };
        }

        private void ShowStartupSplash()
        {
            if (splashOverlay != null && !splashOverlay.IsDisposed)
            {
                try
                {
                    Controls.Remove(splashOverlay);
                    splashOverlay.Dispose();
                }
                catch { }
            }
            splashOverlay = new SplashOverlayPanel(delegate
            {
                if (splashOverlay != null && !splashOverlay.IsDisposed)
                {
                    try
                    {
                        Controls.Remove(splashOverlay);
                        splashOverlay.Dispose();
                    }
                    catch { }
                }
                splashOverlay = null;
            });
            Controls.Add(splashOverlay);
            splashOverlay.BringToFront();
            splashOverlay.Focus();
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            RemoteSessionControl active = GetActiveRemoteSession();
            if (active != null && active.HasScreenFocus)
            {
                Keys k = keyData & Keys.KeyCode;
                if (k == Keys.Tab || k == Keys.Up || k == Keys.Down || k == Keys.Left || k == Keys.Right)
                {
                    KeyEventArgs kea = new KeyEventArgs(keyData);
                    if (active.HandleRemoteKeyDown(kea)) return true;
                }
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        private void OnMainKeyDown(object sender, KeyEventArgs e)
        {
            RemoteSessionControl active = GetActiveRemoteSession();
            if (active != null) active.HandleRemoteKeyDown(e);
        }

        private void OnMainKeyPress(object sender, KeyPressEventArgs e)
        {
            RemoteSessionControl active = GetActiveRemoteSession();
            if (active != null) active.HandleRemoteKeyPress(e);
        }

        private RemoteSessionControl GetActiveRemoteSession()
        {
            if (string.IsNullOrEmpty(activeRemoteMachineId)) return null;
            RemoteSessionControl ctrl = null;
            lock (openSessionsLock)
            {
                openSessions.TryGetValue(activeRemoteMachineId, out ctrl);
            }
            if (ctrl != null && !ctrl.IsDisposed && ctrl.Visible) return ctrl;
            return null;
        }

        private void StartWsSendWorker()
        {
            wsSendWorker = new Thread(delegate()
            {
                while (!wsSendStop)
                {
                    wsSendSignal.WaitOne(100);
                    while (!wsSendStop)
                    {
                        ClientWebSocket sock = ws;
                        if (sock == null || sock.State != WebSocketState.Open) break;

                        Dictionary<string, object> next = null;
                        lock (wsQueueLock)
                        {
                            if (wsHighQueue.Count > 0) next = wsHighQueue.Dequeue();
                            else if (wsNormalQueue.Count > 0) next = wsNormalQueue.Dequeue();
                        }
                        if (next == null) break;
                        try
                        {
                            if (sock.State != WebSocketState.Open) break;
                            byte[] bytes = Encoding.UTF8.GetBytes(JsonHelper.Serialize(next));
                            if (!sock.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).Wait(4000))
                            {
                                try { sock.Abort(); } catch { }
                                break;
                            }
                        }
                        catch
                        {
                            try { sock.Abort(); } catch { }
                            break;
                        }
                    }
                }
            });
            wsSendWorker.IsBackground = true;
            wsSendWorker.Start();
        }

        private void SendWs(object payload)
        {
            Dictionary<string, object> dict = payload as Dictionary<string, object>;
            if (dict == null) return;
            string msgType = JsonHelper.GetStr(dict, "type", "");
            string targetId = JsonHelper.GetStr(dict, "machineId", "");
            string evType = "";
            if (msgType == "admin:input" && dict.ContainsKey("event"))
            {
                Dictionary<string, object> ev = dict["event"] as Dictionary<string, object>;
                if (ev != null) evType = JsonHelper.GetStr(ev, "type", "");
            }

            bool isLowPriority = (msgType == "admin:frame_ack");

            lock (wsQueueLock)
            {
                if (isLowPriority)
                {
                    if (wsNormalQueue.Count > 0)
                    {
                        Queue<Dictionary<string, object>> compacted = new Queue<Dictionary<string, object>>(wsNormalQueue.Count + 1);
                        while (wsNormalQueue.Count > 0)
                        {
                            Dictionary<string, object> queued = wsNormalQueue.Dequeue();
                            if (!(JsonHelper.GetStr(queued, "type", "") == "admin:frame_ack" && JsonHelper.GetStr(queued, "machineId", "") == targetId))
                            {
                                compacted.Enqueue(queued);
                            }
                        }
                        while (compacted.Count > 0) wsNormalQueue.Enqueue(compacted.Dequeue());
                    }
                    wsNormalQueue.Enqueue(dict);
                }
                else
                {
                    if (evType == "mousemove" && wsHighQueue.Count > 0)
                    {
                        // Coalesce superseded mousemove events for the same machine to prevent stale cursor lag
                        Queue<Dictionary<string, object>> compacted = new Queue<Dictionary<string, object>>(wsHighQueue.Count + 1);
                        while (wsHighQueue.Count > 0)
                        {
                            Dictionary<string, object> queued = wsHighQueue.Dequeue();
                            string qType = JsonHelper.GetStr(queued, "type", "");
                            string qId = JsonHelper.GetStr(queued, "machineId", "");
                            string qEv = "";
                            if (qType == "admin:input" && queued.ContainsKey("event"))
                            {
                                Dictionary<string, object> qe = queued["event"] as Dictionary<string, object>;
                                if (qe != null) qEv = JsonHelper.GetStr(qe, "type", "");
                            }
                            if (!(qEv == "mousemove" && qId == targetId))
                            {
                                compacted.Enqueue(queued);
                            }
                        }
                        while (compacted.Count > 0) wsHighQueue.Enqueue(compacted.Dequeue());
                    }
                    wsHighQueue.Enqueue(dict);
                }
            }
            try { wsSendSignal.Set(); } catch { }
        }

        private void BuildAuthView()
        {
            pnlAuth = new Panel();
            pnlAuth.Dock = DockStyle.Fill;
            pnlAuth.BackColor = Branding.Bg;

            // Top header bar
            Panel authTop = new Panel();
            authTop.Dock = DockStyle.Top;
            authTop.Height = 60;
            authTop.BackColor = Branding.Bg;
            authTop.Cursor = Cursors.Hand;
            authTop.Click += delegate { ShowStartupSplash(); };
            authTop.Paint += delegate(object s, PaintEventArgs e)
            {
                Branding.PaintVDeskHorizontalWordmark(e.Graphics, 44f, 16f, 28f, Branding.TextPrimary, 13f);
                using (Pen p = new Pen(Branding.Border, 1f))
                {
                    e.Graphics.DrawLine(p, 168, 19, 168, 39);
                }
                using (Font f = new Font("Segoe UI", 9.5f))
                using (SolidBrush br = new SolidBrush(Branding.Muted))
                {
                    e.Graphics.DrawString("Acesso Remoto", f, br, 180f, 21f);
                }
            };
            Label lblTopRight = new Label();
            lblTopRight.Text = "Console Exclusivo TI";
            lblTopRight.ForeColor = Branding.Muted;
            lblTopRight.Font = new Font("Segoe UI", 9f);
            lblTopRight.AutoSize = true;
            authTop.Controls.Add(lblTopRight);
            authTop.Resize += delegate
            {
                lblTopRight.Location = new Point(Math.Max(300, authTop.Width - lblTopRight.Width - 44), 21);
            };
            lblTopRight.Location = new Point(1080, 21);

            // Bottom footer bar
            Panel authFooter = new Panel();
            authFooter.Dock = DockStyle.Bottom;
            authFooter.Height = 48;
            authFooter.BackColor = Branding.Bg;
            authFooter.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Branding.Border, 1f))
                {
                    e.Graphics.DrawLine(p, 44, 0, Math.Max(45, authFooter.Width - 44), 0);
                }
            };
            Label lblFootLeft = new Label();
            lblFootLeft.Text = "vDesk Tecnologia em Acesso Remoto";
            lblFootLeft.ForeColor = Branding.Muted;
            lblFootLeft.Font = new Font("Segoe UI", 8.5f);
            lblFootLeft.AutoSize = true;
            lblFootLeft.Location = new Point(44, 15);
            authFooter.Controls.Add(lblFootLeft);

            Label lblFootRight = new Label();
            lblFootRight.Text = "vDesk — Console Corporativo";
            lblFootRight.ForeColor = Branding.Muted;
            lblFootRight.Font = new Font("Segoe UI", 8.5f);
            lblFootRight.AutoSize = true;
            authFooter.Controls.Add(lblFootRight);
            authFooter.Resize += delegate
            {
                lblFootRight.Location = new Point(Math.Max(300, authFooter.Width - lblFootRight.Width - 44), 15);
            };
            lblFootRight.Location = new Point(1020, 15);

            // Center two-column stage
            Panel authStage = new Panel();
            authStage.Dock = DockStyle.Fill;
            authStage.BackColor = Branding.Bg;

            Panel centerRow = new Panel();
            centerRow.Width = 930;
            centerRow.Height = 470;
            centerRow.BackColor = Branding.Bg;

            // Left Hero Column
            Panel leftHero = new Panel();
            leftHero.Width = 445;
            leftHero.Height = 420;
            leftHero.Location = new Point(0, 34);
            leftHero.BackColor = Branding.Bg;
            leftHero.Paint += delegate(object s, PaintEventArgs e)
            {
                Branding.PaintVDeskEyeMark(e.Graphics, 2f, 20f, 56f, true);
                using (Pen sep = new Pen(Branding.Border, 1f))
                {
                    e.Graphics.DrawLine(sep, 2, 114, 435, 114);
                }
                Branding.PaintVectorIcon(e.Graphics, "shield", 2f, 138f, 20f, Branding.Emerald);
                Branding.PaintVectorIcon(e.Graphics, "lock", 2f, 240f, 20f, Branding.EmeraldLight);
            };

            Label lblHeroTitle = new Label();
            lblHeroTitle.Text = "vDesk Corporativo";
            lblHeroTitle.Font = new Font("Segoe UI", 19.5f, FontStyle.Bold);
            lblHeroTitle.ForeColor = Branding.Dark;
            lblHeroTitle.AutoSize = true;
            lblHeroTitle.Location = new Point(72, 16);
            leftHero.Controls.Add(lblHeroTitle);

            Label lblHeroSub = new Label();
            lblHeroSub.Text = "Acesso remoto direto e gestão centralizada de estações";
            lblHeroSub.Font = new Font("Segoe UI", 10f);
            lblHeroSub.ForeColor = Branding.Muted;
            lblHeroSub.AutoSize = false;
            lblHeroSub.Width = 365;
            lblHeroSub.Height = 40;
            lblHeroSub.Location = new Point(74, 54);
            leftHero.Controls.Add(lblHeroSub);

            Label lblF1Title = new Label();
            lblF1Title.Text = "Acesso restrito à equipe de TI";
            lblF1Title.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            lblF1Title.ForeColor = Branding.Dark;
            lblF1Title.AutoSize = true;
            lblF1Title.Location = new Point(34, 136);
            leftHero.Controls.Add(lblF1Title);

            Label lblF1Desc = new Label();
            lblF1Desc.Text = "Somente contas com perfil Administrador de TI podem visualizar o parque de máquinas e abrir sessões remotas. Estações finais não possuem interface de operador.";
            lblF1Desc.Font = new Font("Segoe UI", 9f);
            lblF1Desc.ForeColor = Branding.Muted;
            lblF1Desc.AutoSize = false;
            lblF1Desc.Width = 400;
            lblF1Desc.Height = 60;
            lblF1Desc.Location = new Point(34, 160);
            leftHero.Controls.Add(lblF1Desc);

            Label lblF2Title = new Label();
            lblF2Title.Text = "Conexão direta sem aceite na tela";
            lblF2Title.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            lblF2Title.ForeColor = Branding.Dark;
            lblF2Title.AutoSize = true;
            lblF2Title.Location = new Point(34, 238);
            leftHero.Controls.Add(lblF2Title);

            Label lblF2Desc = new Label();
            lblF2Desc.Text = "O agente instalado nas estações opera silenciosamente em segundo plano e libera controle total de mouse, teclado e múltiplos monitores ao administrador autenticado.";
            lblF2Desc.Font = new Font("Segoe UI", 9f);
            lblF2Desc.ForeColor = Branding.Muted;
            lblF2Desc.AutoSize = false;
            lblF2Desc.Width = 400;
            lblF2Desc.Height = 64;
            lblF2Desc.Location = new Point(34, 262);
            leftHero.Controls.Add(lblF2Desc);

            // Right White Auth Card
            authCard = new RoundedPanel();
            authCard.FillColor = Branding.CardBg;
            authCard.StrokeColor = Branding.Border;
            authCard.CornerRadius = 12;
            authCard.Width = 432;
            authCard.Height = 468;
            authCard.Location = new Point(494, 0);

            lblAuthTitle = new Label();
            lblAuthTitle.Text = "Configurar Administrador Inicial";
            lblAuthTitle.Font = new Font("Segoe UI", 14.5f, FontStyle.Bold);
            lblAuthTitle.ForeColor = Branding.Dark;
            lblAuthTitle.AutoSize = true;
            lblAuthTitle.Location = new Point(28, 26);
            authCard.Controls.Add(lblAuthTitle);

            lblAuthDesc = new Label();
            lblAuthDesc.Text = "Defina a primeira conta de Administrador de TI para liberar o console vDesk.";
            lblAuthDesc.Font = new Font("Segoe UI", 9f);
            lblAuthDesc.ForeColor = Branding.Muted;
            lblAuthDesc.AutoSize = false;
            lblAuthDesc.Width = 376;
            lblAuthDesc.Height = 36;
            lblAuthDesc.Location = new Point(28, 56);
            authCard.Controls.Add(lblAuthDesc);

            lblAuthName = new Label();
            lblAuthName.Text = "Nome completo";
            lblAuthName.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblAuthName.ForeColor = Color.FromArgb(209, 213, 219);
            lblAuthName.AutoSize = true;
            authCard.Controls.Add(lblAuthName);

            txtAuthNameBox = new RoundedInputBox("Ex.: Carlos Eduardo — TI", false);
            txtAuthNameBox.Width = 376;
            authCard.Controls.Add(txtAuthNameBox);

            lblAuthEmail = new Label();
            lblAuthEmail.Text = "E-mail corporativo";
            lblAuthEmail.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblAuthEmail.ForeColor = Color.FromArgb(209, 213, 219);
            lblAuthEmail.AutoSize = true;
            authCard.Controls.Add(lblAuthEmail);

            txtAuthEmailBox = new RoundedInputBox("ti@empresa.com.br", false);
            txtAuthEmailBox.Width = 376;
            authCard.Controls.Add(txtAuthEmailBox);

            lblAuthPass = new Label();
            lblAuthPass.Text = "Senha (mínimo 8 caracteres)";
            lblAuthPass.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblAuthPass.ForeColor = Color.FromArgb(209, 213, 219);
            lblAuthPass.AutoSize = true;
            authCard.Controls.Add(lblAuthPass);

            txtAuthPassBox = new RoundedInputBox("••••••••••••", true);
            txtAuthPassBox.Width = 376;
            txtAuthPassBox.InnerBox.KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; SubmitAuth(); }
            };
            authCard.Controls.Add(txtAuthPassBox);

            lblAuthError = new Label();
            lblAuthError.ForeColor = Color.FromArgb(248, 113, 113);
            lblAuthError.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            lblAuthError.AutoSize = false;
            lblAuthError.Width = 376;
            lblAuthError.Height = 20;
            authCard.Controls.Add(lblAuthError);

            btnAuthSubmit = new RoundedActionButton();
            btnAuthSubmit.Text = "Criar Administrador e Entrar  →";
            btnAuthSubmit.FillColor = Branding.Red;
            btnAuthSubmit.HoverColor = Branding.RedHover;
            btnAuthSubmit.StrokeColor = Color.Empty;
            btnAuthSubmit.ForeColor = Color.White;
            btnAuthSubmit.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            btnAuthSubmit.Width = 376;
            btnAuthSubmit.Height = 42;
            btnAuthSubmit.Click += delegate { SubmitAuth(); };
            authCard.Controls.Add(btnAuthSubmit);

            lnkToggleServer = new LinkLabel();
            lnkToggleServer.Text = "Servidor: " + api.BaseUrl + "  (alterar)";
            lnkToggleServer.LinkColor = Branding.Muted;
            lnkToggleServer.ActiveLinkColor = Branding.Red;
            lnkToggleServer.Font = new Font("Segoe UI", 8f);
            lnkToggleServer.AutoSize = true;
            lnkToggleServer.Click += delegate
            {
                pnlServerEdit.Visible = !pnlServerEdit.Visible;
                LayoutAuthCard();
            };
            authCard.Controls.Add(lnkToggleServer);

            pnlServerEdit = new Panel();
            pnlServerEdit.Width = 376;
            pnlServerEdit.Height = 38;
            pnlServerEdit.Visible = false;
            pnlServerEdit.BackColor = Branding.CardBg;

            txtServerUrlBox = new RoundedInputBox("http://10.0.0.1:3000", false);
            txtServerUrlBox.InnerBox.Text = api.BaseUrl;
            txtServerUrlBox.Width = 280;
            txtServerUrlBox.Height = 34;
            txtServerUrlBox.Location = new Point(0, 2);
            pnlServerEdit.Controls.Add(txtServerUrlBox);

            RoundedActionButton btnTestSrv = new RoundedActionButton();
            btnTestSrv.Text = "Conectar";
            btnTestSrv.Width = 88;
            btnTestSrv.Height = 34;
            btnTestSrv.Location = new Point(288, 2);
            btnTestSrv.Click += delegate
            {
                api = new ApiClient(txtServerUrlBox.InnerBox.Text);
                Branding.SaveServerUrl(api.BaseUrl);
                lnkToggleServer.Text = "Servidor: " + api.BaseUrl + "  (alterar)";
                CheckServerStatus();
            };
            pnlServerEdit.Controls.Add(btnTestSrv);
            authCard.Controls.Add(pnlServerEdit);

            centerRow.Controls.Add(leftHero);
            centerRow.Controls.Add(authCard);
            authStage.Controls.Add(centerRow);

            authStage.Resize += delegate
            {
                centerRow.Location = new Point(
                    Math.Max(20, (authStage.ClientSize.Width - centerRow.Width) / 2),
                    Math.Max(16, (authStage.ClientSize.Height - centerRow.Height) / 2)
                );
            };

            pnlAuth.Controls.Add(authStage);
            pnlAuth.Controls.Add(authTop);
            pnlAuth.Controls.Add(authFooter);
            Controls.Add(pnlAuth);

            LayoutAuthCard();
        }

        private void LayoutAuthCard()
        {
            int y = 104;
            lblAuthName.Visible = needsSetup;
            txtAuthNameBox.Visible = needsSetup;
            if (needsSetup)
            {
                lblAuthName.Location = new Point(28, y);
                txtAuthNameBox.Location = new Point(28, y + 21);
                y += 72;
            }
            lblAuthEmail.Location = new Point(28, y);
            txtAuthEmailBox.Location = new Point(28, y + 21);
            y += 72;

            lblAuthPass.Text = needsSetup ? "Senha (mínimo 8 caracteres)" : "Senha corporativa";
            lblAuthPass.Location = new Point(28, y);
            txtAuthPassBox.Location = new Point(28, y + 21);
            y += 70;

            bool hasErr = !string.IsNullOrEmpty(lblAuthError.Text);
            lblAuthError.Visible = hasErr;
            if (hasErr)
            {
                lblAuthError.Location = new Point(28, y);
                y += 28;
            }

            btnAuthSubmit.Location = new Point(28, y + 2);
            y += 54;

            lnkToggleServer.Location = new Point(28, y + 2);
            y += 22;

            if (pnlServerEdit.Visible)
            {
                pnlServerEdit.Location = new Point(28, y + 4);
                y += 46;
            }

            authCard.Height = Math.Max(360, y + 18);
            authCard.Location = new Point(494, Math.Max(0, (470 - authCard.Height) / 2));
        }

        private void BuildMainView()
        {
            pnlMain = new Panel();
            pnlMain.Dock = DockStyle.Fill;
            pnlMain.BackColor = Branding.Bg;
            pnlMain.Visible = false;

            // Left dark sidebar (242px)
            sidebar = new Panel();
            sidebar.Width = 242;
            sidebar.Dock = DockStyle.Left;
            sidebar.BackColor = Branding.SidebarBg;

            Panel sideBrand = new Panel();
            sideBrand.Dock = DockStyle.Top;
            sideBrand.Height = 88;
            sideBrand.BackColor = Branding.SidebarBg;
            sideBrand.Cursor = Cursors.Hand;
            sideBrand.Click += delegate { ShowStartupSplash(); };
            sideBrand.Paint += delegate(object s, PaintEventArgs e)
            {
                Branding.PaintVDeskHorizontalWordmark(e.Graphics, 18f, 16f, 28f, Color.White, 12.5f);
                using (Pen p = new Pen(Branding.SidebarBorder))
                {
                    e.Graphics.DrawLine(p, 0, sideBrand.Height - 1, sideBrand.Width, sideBrand.Height - 1);
                }
            };

            Label lblSideSub = new Label();
            lblSideSub.Text = "CONSOLE TI";
            lblSideSub.ForeColor = Color.FromArgb(156, 163, 175);
            lblSideSub.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            lblSideSub.AutoSize = true;
            lblSideSub.Location = new Point(18, 52);
            sideBrand.Controls.Add(lblSideSub);

            lblSidebarOnlineCount = new Label();
            lblSidebarOnlineCount.Text = "0/0 online";
            lblSidebarOnlineCount.ForeColor = Color.FromArgb(156, 163, 175);
            lblSidebarOnlineCount.Font = new Font("Consolas", 8.5f);
            lblSidebarOnlineCount.AutoSize = false;
            lblSidebarOnlineCount.Width = 110;
            lblSidebarOnlineCount.Height = 18;
            lblSidebarOnlineCount.TextAlign = ContentAlignment.MiddleRight;
            lblSidebarOnlineCount.Location = new Point(116, 51);
            sideBrand.Controls.Add(lblSidebarOnlineCount);

            Panel sideNav = new Panel();
            sideNav.Dock = DockStyle.Fill;
            sideNav.BackColor = Branding.SidebarBg;

            navBtnGrid = new SidebarNavItem("Grade ao Vivo", "grid");
            navBtnGrid.Location = new Point(14, 16);
            navBtnGrid.Click += delegate { SwitchSection("grid"); };

            navBtnInventory = new SidebarNavItem("Estações", "monitor");
            navBtnInventory.Location = new Point(14, 60);
            navBtnInventory.Click += delegate { SwitchSection("inventory"); };

            navBtnNet = new SidebarNavItem("PCs na Rede", "network");
            navBtnNet.Location = new Point(14, 104);
            navBtnNet.Click += delegate { SwitchSection("network"); };

            navBtnTeam = new SidebarNavItem("Equipe de TI", "users");
            navBtnTeam.Location = new Point(14, 148);
            navBtnTeam.Click += delegate { SwitchSection("team"); };

            navBtnExe = new SidebarNavItem("Baixar vDesk", "download");
            navBtnExe.Location = new Point(14, 192);
            navBtnExe.Click += delegate { SwitchSection("download"); };

            sideNav.Controls.Add(navBtnGrid);
            sideNav.Controls.Add(navBtnInventory);
            sideNav.Controls.Add(navBtnNet);
            sideNav.Controls.Add(navBtnTeam);
            sideNav.Controls.Add(navBtnExe);

            Panel sideFooter = new Panel();
            sideFooter.Dock = DockStyle.Bottom;
            sideFooter.Height = 132;
            sideFooter.BackColor = Branding.SidebarBg;
            sideFooter.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Branding.SidebarBorder))
                {
                    e.Graphics.DrawLine(p, 0, 0, sideFooter.Width, 0);
                }
            };

            lblSidebarAdminName = new Label();
            lblSidebarAdminName.Text = "Administrador TI";
            lblSidebarAdminName.ForeColor = Color.White;
            lblSidebarAdminName.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblSidebarAdminName.AutoSize = false;
            lblSidebarAdminName.Width = 208;
            lblSidebarAdminName.Height = 20;
            lblSidebarAdminName.Location = new Point(16, 14);
            sideFooter.Controls.Add(lblSidebarAdminName);

            lblSidebarAdminEmail = new Label();
            lblSidebarAdminEmail.Text = "ti@empresa.com.br";
            lblSidebarAdminEmail.ForeColor = Color.FromArgb(156, 163, 175);
            lblSidebarAdminEmail.Font = new Font("Segoe UI", 8f);
            lblSidebarAdminEmail.AutoSize = false;
            lblSidebarAdminEmail.Width = 208;
            lblSidebarAdminEmail.Height = 17;
            lblSidebarAdminEmail.Location = new Point(16, 35);
            sideFooter.Controls.Add(lblSidebarAdminEmail);

            Label lblRole = new Label();
            lblRole.Text = "Perfil: Administrador de TI";
            lblRole.ForeColor = Color.FromArgb(156, 163, 175);
            lblRole.Font = new Font("Segoe UI", 8f);
            lblRole.AutoSize = true;
            lblRole.Location = new Point(16, 53);
            sideFooter.Controls.Add(lblRole);

            RoundedActionButton btnLogout = new RoundedActionButton();
            btnLogout.Text = "Encerrar Sessão";
            btnLogout.IconName = "logout";
            btnLogout.FillColor = Branding.SidebarBg;
            btnLogout.HoverColor = Branding.SidebarHover;
            btnLogout.StrokeColor = Color.FromArgb(46, 51, 60);
            btnLogout.ForeColor = Color.FromArgb(209, 213, 219);
            btnLogout.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            btnLogout.Location = new Point(16, 82);
            btnLogout.Width = 210;
            btnLogout.Height = 34;
            btnLogout.Click += delegate
            {
                if (autoRefreshTimer != null) autoRefreshTimer.Stop();
                CloseAllSessions();
                CloseWebSocket();
                api.Token = null;
                pnlMain.Visible = false;
                pnlAuth.Visible = true;
            };
            sideFooter.Controls.Add(btnLogout);

            sidebar.Controls.Add(sideNav);
            sidebar.Controls.Add(sideBrand);
            sidebar.Controls.Add(sideFooter);

            // Workspace right of sidebar
            Panel workspace = new Panel();
            workspace.Dock = DockStyle.Fill;
            workspace.BackColor = Branding.Bg;

            header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 66;
            header.BackColor = Branding.SidebarBg;
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Branding.Border))
                {
                    e.Graphics.DrawLine(p, 0, header.Height - 1, header.Width, header.Height - 1);
                }
            };

            lblPageTitle = new Label();
            lblPageTitle.UseMnemonic = false;
            lblPageTitle.Text = "Grade ao Vivo";
            lblPageTitle.ForeColor = Branding.Dark;
            lblPageTitle.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            lblPageTitle.AutoSize = true;
            lblPageTitle.Location = new Point(26, 11);
            header.Controls.Add(lblPageTitle);

            lblPageSubtitle = new Label();
            lblPageSubtitle.UseMnemonic = false;
            lblPageSubtitle.Text = "Monitoramento simultâneo e acesso direto às estações";
            lblPageSubtitle.ForeColor = Branding.Muted;
            lblPageSubtitle.Font = new Font("Segoe UI", 8.5f);
            lblPageSubtitle.AutoSize = true;
            lblPageSubtitle.Location = new Point(26, 37);
            header.Controls.Add(lblPageSubtitle);

            lblHeaderStats = new Label();
            lblHeaderStats.UseMnemonic = false;
            lblHeaderStats.Text = "0 ativas · 0 conectadas";
            lblHeaderStats.ForeColor = Branding.Muted;
            lblHeaderStats.Font = new Font("Consolas", 9f);
            lblHeaderStats.AutoSize = false;
            lblHeaderStats.Width = 220;
            lblHeaderStats.Height = 20;
            lblHeaderStats.TextAlign = ContentAlignment.MiddleRight;
            header.Controls.Add(lblHeaderStats);
            header.Resize += delegate
            {
                lblHeaderStats.Location = new Point(Math.Max(300, header.ClientSize.Width - lblHeaderStats.Width - 26), 23);
            };
            lblHeaderStats.Location = new Point(780, 23);

            // Top Session Tabs Bar (appears automatically when 1+ remote session tabs are open)
            pnlSessionTabs = new Panel();
            pnlSessionTabs.Dock = DockStyle.Top;
            pnlSessionTabs.Height = 40;
            pnlSessionTabs.BackColor = Color.FromArgb(16, 19, 25);
            pnlSessionTabs.Visible = false;
            pnlSessionTabs.Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Branding.Border))
                {
                    e.Graphics.DrawLine(p, 0, pnlSessionTabs.Height - 1, pnlSessionTabs.Width, pnlSessionTabs.Height - 1);
                }
            };
            flowSessionTabs = new FlowLayoutPanel();
            flowSessionTabs.Dock = DockStyle.Fill;
            flowSessionTabs.WrapContents = false;
            flowSessionTabs.AutoScroll = true;
            flowSessionTabs.Padding = new Padding(18, 6, 18, 0);
            pnlSessionTabs.Controls.Add(flowSessionTabs);

            // Main host container holding either Dashboard pages OR Active Embedded Session
            Panel mainStage = new Panel();
            mainStage.Dock = DockStyle.Fill;
            mainStage.BackColor = Branding.Bg;

            contentHost = new Panel();
            contentHost.Dock = DockStyle.Fill;
            contentHost.BackColor = Branding.Bg;
            contentHost.Padding = new Padding(26, 20, 26, 20);

            sessionHost = new Panel();
            sessionHost.Dock = DockStyle.Fill;
            sessionHost.BackColor = Color.FromArgb(10, 12, 16);
            sessionHost.Visible = false;

            mainStage.Controls.Add(sessionHost);
            mainStage.Controls.Add(contentHost);

            // Page 1: Grade ao Vivo (clean toolbar + grid / centered empty card matching screenshot)
            pageGrid = new Panel();
            pageGrid.Dock = DockStyle.Fill;
            pageGrid.BackColor = Branding.Bg;

            Panel gridToolbar = new Panel();
            gridToolbar.Dock = DockStyle.Top;
            gridToolbar.Height = 82;
            gridToolbar.BackColor = Branding.Bg;

            txtSearchMachineBox = new RoundedInputBox("Buscar host, ID, usuário, IP ou setor...", false);
            txtSearchMachineBox.SetIcon("search");
            txtSearchMachineBox.Height = 36;
            txtSearchMachineBox.Width = 240;
            txtSearchMachineBox.Location = new Point(0, 2);
            txtSearchMachineBox.InnerBox.TextChanged += delegate { RenderMachineCards(); };
            gridToolbar.Controls.Add(txtSearchMachineBox);

            RoundedPanel segHost = new RoundedPanel();
            segHost.FillColor = Branding.CardBg;
            segHost.StrokeColor = Color.Empty;
            segHost.CornerRadius = 7;
            segHost.Width = 186;
            segHost.Height = 36;
            segHost.Location = new Point(252, 2);
            segHost.Padding = new Padding(3);

            segBtnAll = MakeSegmentButton("Todas", 3);
            segBtnOnline = MakeSegmentButton("Online", 63);
            segBtnOffline = MakeSegmentButton("Offline", 123);
            segBtnAll.Click += delegate { SetStatusFilter("all"); };
            segBtnOnline.Click += delegate { SetStatusFilter("online"); };
            segBtnOffline.Click += delegate { SetStatusFilter("offline"); };
            segHost.Controls.Add(segBtnAll);
            segHost.Controls.Add(segBtnOnline);
            segHost.Controls.Add(segBtnOffline);
            gridToolbar.Controls.Add(segHost);

            cmbFilterGroup = new ComboBox();
            cmbFilterGroup.DropDownStyle = ComboBoxStyle.DropDownList;
            cmbFilterGroup.FlatStyle = FlatStyle.Flat;
            cmbFilterGroup.BackColor = Branding.InputBg;
            cmbFilterGroup.ForeColor = Branding.TextPrimary;
            cmbFilterGroup.Font = new Font("Segoe UI", 9f);
            cmbFilterGroup.Width = 185;
            cmbFilterGroup.Location = new Point(0, 48);
            cmbFilterGroup.SelectedIndexChanged += delegate { RenderMachineCards(); };
            gridToolbar.Controls.Add(cmbFilterGroup);

            // Right subtle action cluster
            FlowLayoutPanel rightActions = new FlowLayoutPanel();
            rightActions.AutoSize = true;
            rightActions.WrapContents = true;
            rightActions.BackColor = Branding.Bg;

            btnRefreshThumbs = new RoundedActionButton();
            btnRefreshThumbs.Text = "Atualizar Miniaturas";
            btnRefreshThumbs.IconName = "refresh";
            btnRefreshThumbs.Width = 158;
            btnRefreshThumbs.Height = 34;
            btnRefreshThumbs.Margin = new Padding(0, 0, 8, 6);
            btnRefreshThumbs.Click += delegate { BatchAction("request_thumbnails", null); LoadMachinesAndGroups(); };

            btnLockBulk = new RoundedActionButton();
            btnLockBulk.Text = "Bloquear (0)";
            btnLockBulk.IconName = "lock";
            btnLockBulk.Width = 114;
            btnLockBulk.Height = 34;
            btnLockBulk.Margin = new Padding(0, 0, 8, 6);
            btnLockBulk.Click += delegate { BatchAction("lock", null); };

            btnUnlockBulk = new RoundedActionButton();
            btnUnlockBulk.Text = "Desbloquear";
            btnUnlockBulk.IconName = "unlock";
            btnUnlockBulk.Width = 118;
            btnUnlockBulk.Height = 34;
            btnUnlockBulk.Margin = new Padding(0, 0, 0, 6);
            btnUnlockBulk.Click += delegate { BatchAction("unlock", null); };

            btnBroadcastMsg = new RoundedActionButton();
            btnBroadcastMsg.Text = "Enviar Aviso";
            btnBroadcastMsg.IconName = "message";
            btnBroadcastMsg.Width = 124;
            btnBroadcastMsg.Height = 34;
            btnBroadcastMsg.Margin = new Padding(0, 0, 0, 0);
            btnBroadcastMsg.Click += delegate
            {
                string msg = PromptDialog.Show("Enviar Aviso às Estações Online", "Mensagem exibida na tela dos computadores:", "");
                if (!string.IsNullOrWhiteSpace(msg))
                {
                    BatchAction("broadcast_message", msg.Trim());
                }
            };

            btnConsentToggle = new RoundedActionButton();
            btnConsentToggle.Text = "Pedir Permissão: Não";
            btnConsentToggle.IconName = "shield";
            btnConsentToggle.Width = 200;
            btnConsentToggle.Height = 34;
            btnConsentToggle.Margin = new Padding(0, 0, 0, 0);
            btnConsentToggle.Click += delegate
            {
                askPermissionOnConnect = !askPermissionOnConnect;
                UpdateConsentToggleAppearance();
            };
            UpdateConsentToggleAppearance();

            rightActions.Controls.Add(btnRefreshThumbs);
            rightActions.Controls.Add(btnLockBulk);
            rightActions.Controls.Add(btnUnlockBulk);
            gridToolbar.Controls.Add(btnConsentToggle);
            gridToolbar.Controls.Add(btnBroadcastMsg);
            gridToolbar.Controls.Add(rightActions);

            gridToolbar.Resize += delegate
            {
                int w = gridToolbar.ClientSize.Width;
                rightActions.Location = new Point(Math.Max(0, w - 406), 2);
                btnConsentToggle.Location = new Point(Math.Max(195, w - 332), 42);
                btnBroadcastMsg.Location = new Point(Math.Max(405, w - 124), 42);
            };

            Panel spacerGrid = new Panel();
            spacerGrid.Dock = DockStyle.Top;
            spacerGrid.Height = 14;

            pnlMachinesGrid = new DoubleBufferedFlowLayoutPanel();
            pnlMachinesGrid.Dock = DockStyle.Fill;
            pnlMachinesGrid.AutoScroll = true;
            pnlMachinesGrid.BackColor = Branding.Bg;
            pnlMachinesGrid.Resize += delegate
            {
                if (emptyGridOuter != null && !emptyGridOuter.IsDisposed && emptyGridCard != null && !emptyGridCard.IsDisposed)
                {
                    emptyGridOuter.Width = Math.Max(540, pnlMachinesGrid.ClientSize.Width - 10);
                    emptyGridCard.Width = Math.Min(540, emptyGridOuter.Width - 20);
                    emptyGridCard.Location = new Point((emptyGridOuter.Width - emptyGridCard.Width) / 2, 16);
                }
            };

            pageGrid.Controls.Add(pnlMachinesGrid);
            pageGrid.Controls.Add(spacerGrid);
            pageGrid.Controls.Add(gridToolbar);

            // Page 2: Estações (Inventory Table)
            pageInventory = new Panel();
            pageInventory.Dock = DockStyle.Fill;
            pageInventory.Visible = false;

            Panel invTop = new Panel();
            invTop.Dock = DockStyle.Top;
            invTop.Height = 46;
            invTop.BackColor = Branding.Bg;

            RoundedActionButton btnInvAccess = new RoundedActionButton();
            btnInvAccess.Text = "Acessar";
            btnInvAccess.FillColor = Branding.Red;
            btnInvAccess.HoverColor = Branding.RedHover;
            btnInvAccess.StrokeColor = Color.Empty;
            btnInvAccess.ForeColor = Color.White;
            btnInvAccess.Width = 148;
            btnInvAccess.Height = 34;
            btnInvAccess.Location = new Point(0, 4);
            btnInvAccess.Click += delegate { AccessSelectedInventoryMachine(); };
            invTop.Controls.Add(btnInvAccess);

            RoundedActionButton btnInvRename = new RoundedActionButton();
            btnInvRename.Text = "Editar Apelido";
            btnInvRename.Width = 120;
            btnInvRename.Height = 34;
            btnInvRename.Location = new Point(156, 4);
            btnInvRename.Click += delegate { RenameSelectedInventoryMachine(); };
            invTop.Controls.Add(btnInvRename);

            RoundedActionButton btnInvLock = new RoundedActionButton();
            btnInvLock.Text = "Bloquear / Liberar";
            btnInvLock.Width = 132;
            btnInvLock.Height = 34;
            btnInvLock.Location = new Point(284, 4);
            btnInvLock.Click += delegate { ToggleLockSelectedInventoryMachine(); };
            invTop.Controls.Add(btnInvLock);

            RoundedActionButton btnInvConsent = new RoundedActionButton();
            btnInvConsent.Text = "Pedir Permissão";
            btnInvConsent.Width = 148;
            btnInvConsent.Height = 34;
            btnInvConsent.Location = new Point(424, 4);
            btnInvConsent.Click += delegate { ToggleConsentSelectedInventoryMachine(); };
            invTop.Controls.Add(btnInvConsent);

            RoundedActionButton btnInvDel = new RoundedActionButton();
            btnInvDel.Text = "Remover Offline";
            btnInvDel.ForeColor = Color.FromArgb(248, 113, 113);
            btnInvDel.Width = 126;
            btnInvDel.Height = 34;
            btnInvDel.Location = new Point(580, 4);
            btnInvDel.Click += delegate { DeleteSelectedInventoryMachine(); };
            invTop.Controls.Add(btnInvDel);

            RoundedPanel invCard = new RoundedPanel();
            invCard.Dock = DockStyle.Fill;
            invCard.FillColor = Branding.CardBg;
            invCard.StrokeColor = Branding.Border;
            invCard.CornerRadius = 10;
            invCard.Padding = new Padding(1);

            dgvInventory = new DataGridView();
            dgvInventory.Dock = DockStyle.Fill;
            dgvInventory.ReadOnly = true;
            dgvInventory.AllowUserToAddRows = false;
            dgvInventory.MultiSelect = false;
            dgvInventory.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            Branding.StyleDataGrid(dgvInventory);
            dgvInventory.Columns.Add("host", "Estação / Host");
            dgvInventory.Columns.Add("idcode", "ID Acesso");
            dgvInventory.Columns.Add("user", "Usuário Windows");
            dgvInventory.Columns.Add("ip", "Endereço IP");
            dgvInventory.Columns.Add("group", "Setor");
            dgvInventory.Columns.Add("consent", "Permissão");
            dgvInventory.Columns.Add("status", "Estado");
            dgvInventory.DoubleClick += delegate { AccessSelectedInventoryMachine(); };
            invCard.Controls.Add(dgvInventory);
            pageInventory.Controls.Add(invCard);
            pageInventory.Controls.Add(invTop);

            // Page 3: PCs na Rede
            pageNet = new Panel();
            pageNet.Dock = DockStyle.Fill;
            pageNet.Visible = false;
            Panel netTop = new Panel();
            netTop.Dock = DockStyle.Top;
            netTop.Height = 46;
            netTop.BackColor = Branding.Bg;

            RoundedActionButton btnScan = new RoundedActionButton();
            btnScan.Text = "Varrer Rede Agora";
            btnScan.FillColor = Branding.Red;
            btnScan.HoverColor = Branding.RedHover;
            btnScan.StrokeColor = Color.Empty;
            btnScan.ForeColor = Color.White;
            btnScan.Width = 160;
            btnScan.Height = 34;
            btnScan.Location = new Point(0, 4);
            btnScan.Click += delegate { ScanNetwork(); };
            netTop.Controls.Add(btnScan);

            lblNetCount = new Label();
            lblNetCount.Text = "Dispositivos encontrados na tabela ARP / rede local";
            lblNetCount.ForeColor = Branding.Muted;
            lblNetCount.AutoSize = true;
            lblNetCount.Location = new Point(176, 12);
            netTop.Controls.Add(lblNetCount);

            RoundedPanel netCard = new RoundedPanel();
            netCard.Dock = DockStyle.Fill;
            netCard.FillColor = Branding.CardBg;
            netCard.StrokeColor = Branding.Border;
            netCard.CornerRadius = 10;
            netCard.Padding = new Padding(1);
            dgvNetwork = new DataGridView();
            dgvNetwork.Dock = DockStyle.Fill;
            dgvNetwork.ReadOnly = true;
            dgvNetwork.AllowUserToAddRows = false;
            dgvNetwork.MultiSelect = false;
            dgvNetwork.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            Branding.StyleDataGrid(dgvNetwork);
            dgvNetwork.Columns.Add("ip", "Endereço IP");
            dgvNetwork.Columns.Add("host", "Hostname");
            dgvNetwork.Columns.Add("accessCode", "ID vDesk");
            dgvNetwork.Columns.Add("mac", "Endereço MAC");
            dgvNetwork.Columns.Add("agent", "Agente vDesk");
            dgvNetwork.CellDoubleClick += delegate(object s, DataGridViewCellEventArgs ev)
            {
                if (ev.RowIndex < 0) return;
                DataGridViewRow row = dgvNetwork.Rows[ev.RowIndex];
                string codeVal = Convert.ToString(row.Cells["accessCode"].Value);
                if (ev.ColumnIndex == 2 && !string.IsNullOrEmpty(codeVal) && codeVal != "—")
                {
                    try { Clipboard.SetText(codeVal); } catch { }
                    ShowDirectConnectStatus("ID " + codeVal + " copiado!", false);
                    return;
                }
                string mid = Convert.ToString(row.Tag);
                if (string.IsNullOrEmpty(mid)) return;
                Dictionary<string, object> m = FindMachineById(mid);
                if (m == null) return;
                if (JsonHelper.GetStr(m, "status", "offline") == "offline")
                {
                    MessageBox.Show("Esta estação está offline no momento.", "PCs na Rede", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                string alias = JsonHelper.GetStr(m, "alias", "");
                string host = JsonHelper.GetStr(m, "hostname", "PC");
                bool reqConsent = JsonHelper.GetBool(m, "requireConsent", false) || askPermissionOnConnect;
                OpenRemoteSession(mid, string.IsNullOrEmpty(alias) ? host : alias, JsonHelper.GetBool(m, "locked", false), JsonHelper.GetList(m, "monitors"), reqConsent);
            };
            netCard.Controls.Add(dgvNetwork);
            pageNet.Controls.Add(netCard);
            pageNet.Controls.Add(netTop);

            // Page 4: Equipe de TI
            pageTeam = new Panel();
            pageTeam.Dock = DockStyle.Fill;
            pageTeam.Visible = false;
            Panel teamTop = new Panel();
            teamTop.Dock = DockStyle.Top;
            teamTop.Height = 46;
            teamTop.BackColor = Branding.Bg;

            RoundedActionButton btnNewAdm = new RoundedActionButton();
            btnNewAdm.Text = "+  Adicionar Administrador TI";
            btnNewAdm.FillColor = Branding.Red;
            btnNewAdm.HoverColor = Branding.RedHover;
            btnNewAdm.StrokeColor = Color.Empty;
            btnNewAdm.ForeColor = Color.White;
            btnNewAdm.Width = 225;
            btnNewAdm.Height = 34;
            btnNewAdm.Location = new Point(0, 4);
            btnNewAdm.Click += delegate { CreateAdminDialog(); };
            teamTop.Controls.Add(btnNewAdm);

            RoundedPanel teamCard = new RoundedPanel();
            teamCard.Dock = DockStyle.Fill;
            teamCard.FillColor = Branding.CardBg;
            teamCard.StrokeColor = Branding.Border;
            teamCard.CornerRadius = 10;
            teamCard.Padding = new Padding(1);
            dgvAdmins = new DataGridView();
            dgvAdmins.Dock = DockStyle.Fill;
            dgvAdmins.ReadOnly = true;
            dgvAdmins.AllowUserToAddRows = false;
            dgvAdmins.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            Branding.StyleDataGrid(dgvAdmins);
            dgvAdmins.Columns.Add("name", "Nome Completo");
            dgvAdmins.Columns.Add("email", "E-mail Corporativo");
            dgvAdmins.Columns.Add("status", "Status");
            teamCard.Controls.Add(dgvAdmins);
            pageTeam.Controls.Add(teamCard);
            pageTeam.Controls.Add(teamTop);

            // Page 5: Baixar vDesk
            pageExe = new Panel();
            pageExe.Dock = DockStyle.Fill;
            pageExe.Visible = false;

            RoundedPanel exeIntro = new RoundedPanel();
            exeIntro.Dock = DockStyle.Top;
            exeIntro.Height = 122;
            exeIntro.FillColor = Branding.CardBg;
            exeIntro.StrokeColor = Branding.Border;
            exeIntro.CornerRadius = 10;
            exeIntro.Paint += delegate(object s, PaintEventArgs e)
            {
                Branding.PaintVDeskEyeMark(e.Graphics, 20f, 20f, 46f, true);
            };
            Label lblExeHdr = new Label();
            lblExeHdr.Text = "Distribuição de Executáveis (.EXE) Pré-Configurados";
            lblExeHdr.Font = new Font("Segoe UI", 11.5f, FontStyle.Bold);
            lblExeHdr.ForeColor = Branding.Dark;
            lblExeHdr.AutoSize = true;
            lblExeHdr.Location = new Point(80, 20);
            exeIntro.Controls.Add(lblExeHdr);

            lblExeSub = new Label();
            lblExeSub.Text = "Cada executável já embute automaticamente o endereço deste servidor (" + api.BaseUrl + ") — sem chave manual.";
            lblExeSub.ForeColor = Branding.Muted;
            lblExeSub.AutoSize = true;
            lblExeSub.Location = new Point(80, 45);
            exeIntro.Controls.Add(lblExeSub);

            Label lblGrp = new Label();
            lblGrp.Text = "Setor padrão para novas estações:";
            lblGrp.ForeColor = Branding.TextPrimary;
            lblGrp.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblGrp.AutoSize = true;
            lblGrp.Location = new Point(80, 80);
            exeIntro.Controls.Add(lblGrp);

            cmbExeGroup = new ComboBox();
            cmbExeGroup.DropDownStyle = ComboBoxStyle.DropDownList;
            cmbExeGroup.Location = new Point(312, 77);
            cmbExeGroup.Width = 260;
            cmbExeGroup.BackColor = Branding.InputBg;
            cmbExeGroup.ForeColor = Branding.TextPrimary;
            exeIntro.Controls.Add(cmbExeGroup);

            RoundedActionButton btnPinDesktop = new RoundedActionButton();
            btnPinDesktop.Text = "Fixar Atalho neste PC";
            btnPinDesktop.Width = 170;
            btnPinDesktop.Height = 30;
            btnPinDesktop.Location = new Point(588, 75);
            btnPinDesktop.Click += delegate
            {
                try
                {
                    Branding.CreateDesktopAndStartShortcuts();
                    MessageBox.Show("Atalho 'vDesk' criado na Área de Trabalho e Menu Iniciar!", "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("Erro ao criar atalho: " + ex.Message, "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            };
            exeIntro.Controls.Add(btnPinDesktop);

            Panel spacerExe = new Panel(); spacerExe.Dock = DockStyle.Top; spacerExe.Height = 16;

            TableLayoutPanel exeCols = new TableLayoutPanel();
            exeCols.Dock = DockStyle.Top;
            exeCols.Height = 248;
            exeCols.ColumnCount = 3;
            exeCols.RowCount = 1;
            exeCols.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.33f));
            exeCols.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.33f));
            exeCols.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.34f));

            exeCols.Controls.Add(MakeExeCard(
                "1. Computadores dos Usuários",
                "vDesk-Estacao.exe",
                "Instale nos PCs normais da empresa (suporta modo silencioso /S para GPO). Conecta automático na Grade ao Vivo.",
                "Baixar .EXE Estação",
                Branding.Red,
                new Padding(0, 0, 12, 0),
                delegate
                {
                    string grp = cmbExeGroup.SelectedItem != null ? Convert.ToString(cmbExeGroup.SelectedItem) : "Matriz — Administrativo";
                    DownloadExeToDisk("/api/download/station-exe?group=" + Uri.EscapeDataString(grp), "vDesk-Estacao.exe");
                }
            ), 0, 0);

            exeCols.Controls.Add(MakeExeCard(
                "2. Instalador App da TI",
                "Instalar-vDesk-App.exe",
                "Instalador completo para os PCs da equipe de TI: cria atalho na Área de Trabalho, Menu Iniciar e Programas.",
                "Baixar Instalador App",
                Branding.SurfaceBg,
                new Padding(0, 0, 12, 0),
                delegate
                {
                    DownloadExeToDisk("/api/download/panel-installer-exe", "Instalar-vDesk-App.exe");
                }
            ), 1, 0);

            exeCols.Controls.Add(MakeExeCard(
                "3. Servidor Windows",
                "vDesk-Servidor.exe",
                "Assistente gráfico para liberar firewall, recompilar ou iniciar o serviço central em outro servidor Windows.",
                "Baixar .EXE Servidor",
                Branding.SurfaceBg,
                new Padding(0),
                delegate
                {
                    DownloadExeToDisk("/api/download/server-exe", "vDesk-Servidor.exe");
                }
            ), 2, 0);

            pageExe.Controls.Add(exeCols);
            pageExe.Controls.Add(spacerExe);
            pageExe.Controls.Add(exeIntro);

            // AnyDesk-style Quick Connect by 9-digit ID bar at the top of Dashboard contentHost
            RoundedPanel pnlDirectBar = new RoundedPanel();
            pnlDirectBar.Dock = DockStyle.Top;
            pnlDirectBar.Height = 56;
            pnlDirectBar.FillColor = Branding.CardBg;
            pnlDirectBar.StrokeColor = Branding.Border;
            pnlDirectBar.CornerRadius = 10;

            Label lblDirectTitle = new Label();
            lblDirectTitle.UseMnemonic = false;
            lblDirectTitle.Text = "Conectar por ID:";
            lblDirectTitle.ForeColor = Branding.Dark;
            lblDirectTitle.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            lblDirectTitle.AutoSize = true;
            lblDirectTitle.Location = new Point(16, 18);
            pnlDirectBar.Controls.Add(lblDirectTitle);

            txtDirectIdBox = new RoundedInputBox("Ex: 482 915 037", false);
            txtDirectIdBox.Height = 36;
            txtDirectIdBox.Width = 188;
            txtDirectIdBox.Location = new Point(134, 10);
            txtDirectIdBox.InnerBox.Font = new Font("Consolas", 10.5f, FontStyle.Bold);
            txtDirectIdBox.InnerBox.KeyDown += delegate(object s, KeyEventArgs ke)
            {
                if (ke.KeyCode == Keys.Enter)
                {
                    ke.SuppressKeyPress = true;
                    ConnectByAccessCode();
                }
            };
            pnlDirectBar.Controls.Add(txtDirectIdBox);

            btnDirectConnect = new RoundedActionButton();
            btnDirectConnect.Text = "Conectar  →";
            btnDirectConnect.FillColor = Branding.Emerald;
            btnDirectConnect.HoverColor = Branding.EmeraldHover;
            btnDirectConnect.StrokeColor = Color.Empty;
            btnDirectConnect.ForeColor = Color.White;
            btnDirectConnect.Width = 128;
            btnDirectConnect.Height = 36;
            btnDirectConnect.Location = new Point(332, 10);
            btnDirectConnect.Click += delegate { ConnectByAccessCode(); };
            pnlDirectBar.Controls.Add(btnDirectConnect);

            lblDirectHint = new Label();
            lblDirectHint.UseMnemonic = false;
            lblDirectHint.Text = "Digite o ID de 9 dígitos exibido na estação remota (estilo AnyDesk)";
            lblDirectHint.ForeColor = Branding.Muted;
            lblDirectHint.Font = new Font("Segoe UI", 8.5f);
            lblDirectHint.AutoSize = false;
            lblDirectHint.Height = 20;
            lblDirectHint.Width = 420;
            lblDirectHint.Location = new Point(476, 18);
            lblDirectHint.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            pnlDirectBar.Controls.Add(lblDirectHint);

            Panel pnlDirectSpacer = new Panel();
            pnlDirectSpacer.Dock = DockStyle.Top;
            pnlDirectSpacer.Height = 14;
            pnlDirectSpacer.BackColor = Branding.Bg;

            contentHost.Controls.Add(pageGrid);
            contentHost.Controls.Add(pageInventory);
            contentHost.Controls.Add(pageNet);
            contentHost.Controls.Add(pageTeam);
            contentHost.Controls.Add(pageExe);
            contentHost.Controls.Add(pnlDirectSpacer);
            contentHost.Controls.Add(pnlDirectBar);

            workspace.Controls.Add(mainStage);
            workspace.Controls.Add(pnlSessionTabs);
            workspace.Controls.Add(header);

            pnlMain.Controls.Add(workspace);
            pnlMain.Controls.Add(sidebar);
            Controls.Add(pnlMain);

            SetStatusFilter("all");
            SwitchSection("grid");
        }

        private Button MakeSegmentButton(string text, int x)
        {
            Button b = new Button();
            b.Text = text;
            b.Location = new Point(x, 3);
            b.Width = 58;
            b.Height = 30;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            b.Cursor = Cursors.Hand;
            b.UseVisualStyleBackColor = false;
            return b;
        }

        private void SetStatusFilter(string filter)
        {
            statusFilter = filter;
            StyleSegment(segBtnAll, filter == "all");
            StyleSegment(segBtnOnline, filter == "online");
            StyleSegment(segBtnOffline, filter == "offline");
            RenderMachineCards();
        }

        private void StyleSegment(Button b, bool active)
        {
            if (b == null) return;
            b.BackColor = active ? Branding.Emerald : Branding.CardBg;
            b.ForeColor = active ? Color.White : Branding.Muted;
                    }

        private RoundedPanel MakeExeCard(string title, string fileName, string desc, string btnText, Color btnColor, Padding margin, EventHandler onClick)
        {
            RoundedPanel c = new RoundedPanel();
            c.FillColor = Branding.CardBg;
            c.StrokeColor = Branding.Border;
            c.CornerRadius = 10;
            c.Width = 300;
            c.Dock = DockStyle.Fill;
            c.Margin = margin;
            c.Padding = new Padding(18);

            Label lTitle = new Label();
            lTitle.Text = title;
            lTitle.Font = new Font("Segoe UI", 10.5f, FontStyle.Bold);
            lTitle.ForeColor = Branding.Dark;
            lTitle.AutoSize = true;
            lTitle.Location = new Point(18, 18);
            c.Controls.Add(lTitle);

            Label lFile = new Label();
            lFile.Text = fileName;
            lFile.Font = new Font("Consolas", 8.5f, FontStyle.Bold);
            lFile.ForeColor = Branding.EmeraldLight;
            lFile.AutoSize = true;
            lFile.Location = new Point(18, 44);
            c.Controls.Add(lFile);

            Label lDesc = new Label();
            lDesc.Text = desc;
            lDesc.ForeColor = Branding.Muted;
            lDesc.Font = new Font("Segoe UI", 9f);
            lDesc.Location = new Point(18, 74);
            lDesc.Width = 264;
            lDesc.Height = 96;
            lDesc.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            c.Controls.Add(lDesc);

            RoundedActionButton btn = new RoundedActionButton();
            btn.Text = btnText;
            btn.Height = 38;
            btn.Dock = DockStyle.Bottom;
            btn.FillColor = btnColor;
            btn.HoverColor = btnColor == Branding.Red ? Branding.RedHover : Color.FromArgb(31, 41, 55);
            btn.StrokeColor = Color.Empty;
            btn.ForeColor = Color.White;
            btn.Click += onClick;
            c.Controls.Add(btn);

            return c;
        }

        private void SwitchSection(string section)
        {
            activeSection = section;
            ShowDashboardArea();

            pageGrid.Visible = (section == "grid");
            pageInventory.Visible = (section == "inventory");
            pageNet.Visible = (section == "network");
            pageTeam.Visible = (section == "team");
            pageExe.Visible = (section == "download");

            navBtnGrid.Active = (section == "grid");
            navBtnInventory.Active = (section == "inventory");
            navBtnNet.Active = (section == "network");
            navBtnTeam.Active = (section == "team");
            navBtnExe.Active = (section == "download");

            if (section == "grid")
            {
                lblPageTitle.Text = "Grade ao Vivo";
                lblPageSubtitle.Text = "Monitoramento simultâneo e acesso direto às estações";
            }
            else if (section == "inventory")
            {
                lblPageTitle.Text = "Estações de Trabalho";
                lblPageSubtitle.Text = "Inventário de máquinas conectadas ao servidor";
                RenderInventoryTable();
            }
            else if (section == "network")
            {
                lblPageTitle.Text = "PCs na Rede";
                lblPageSubtitle.Text = "Computadores detectados na rede corporativa e acesso imediato";
                LoadNetworkDevices();
            }
            else if (section == "team")
            {
                lblPageTitle.Text = "Equipe de TI";
                lblPageSubtitle.Text = "Administradores de TI autorizados a operar o vDesk";
                LoadAdmins();
            }
            else if (section == "download")
            {
                lblPageTitle.Text = "Baixar vDesk para Estações";
                lblPageSubtitle.Text = "Instalador pronto para executar nas máquinas — sem chave, sem IP e sem aceite";
            }
        }

        private void ShowDashboardArea()
        {
            if (hostInFullscreen) ApplyHostFullscreen(false);
            activeRemoteMachineId = null;
            sessionHost.Visible = false;
            contentHost.Visible = true;
            RefreshSessionTabsBar();
            RenderMachineCards();
        }

        private void ActivateRemoteTab(string machineId)
        {
            RemoteSessionControl target = null;
            lock (openSessionsLock)
            {
                openSessions.TryGetValue(machineId, out target);
                if (target != null && !target.IsDisposed)
                {
                    foreach (RemoteSessionControl ctrl in openSessions.Values)
                    {
                        ctrl.Visible = (ctrl == target);
                    }
                }
            }
            if (target == null || target.IsDisposed) return;

            activeRemoteMachineId = machineId;
            contentHost.Visible = false;
            sessionHost.Visible = true;
            target.BringToFront();
            target.FocusScreen();
            RefreshSessionTabsBar();
        }

        private void ApplyHostFullscreen(bool fs)
        {
            if (hostInFullscreen == fs) return;
            hostInFullscreen = fs;
            if (fs)
            {
                savedBorderStyle = FormBorderStyle;
                savedWindowState = WindowState;
                sidebar.Visible = false;
                header.Visible = false;
                pnlSessionTabs.Visible = false;
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Maximized;
            }
            else
            {
                FormBorderStyle = savedBorderStyle;
                WindowState = savedWindowState;
                sidebar.Visible = true;
                header.Visible = true;
                RefreshSessionTabsBar();
            }
        }

        private void RefreshSessionTabsBar()
        {
            List<RemoteSessionControl> list = new List<RemoteSessionControl>();
            lock (openSessionsLock)
            {
                foreach (string id in openSessionOrder)
                {
                    RemoteSessionControl c;
                    if (openSessions.TryGetValue(id, out c) && c != null && !c.IsDisposed)
                    {
                        list.Add(c);
                    }
                }
            }

            if (list.Count == 0 || hostInFullscreen)
            {
                pnlSessionTabs.Visible = false;
                flowSessionTabs.Controls.Clear();
                return;
            }

            pnlSessionTabs.Visible = true;
            flowSessionTabs.SuspendLayout();
            flowSessionTabs.Controls.Clear();

            // Dashboard overview tab
            bool dashActive = string.IsNullOrEmpty(activeRemoteMachineId);
            Button btnDashTab = new Button();
            btnDashTab.UseMnemonic = false;
            btnDashTab.Text = "Grade ao Vivo";
            btnDashTab.FlatStyle = FlatStyle.Flat;
            btnDashTab.FlatAppearance.BorderSize = 1;
            btnDashTab.FlatAppearance.BorderColor = dashActive ? Branding.Border : Color.FromArgb(220, 224, 232);
            btnDashTab.BackColor = dashActive ? Branding.Emerald : Branding.CardBg;
            btnDashTab.ForeColor = dashActive ? Color.White : Branding.Muted;
            btnDashTab.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            btnDashTab.AutoSize = true;
            btnDashTab.Height = 32;
            btnDashTab.Padding = new Padding(12, 0, 12, 0);
            btnDashTab.Margin = new Padding(0, 0, 6, 0);
            btnDashTab.Cursor = Cursors.Hand;
            btnDashTab.Click += delegate { SwitchSection(activeSection); };
            flowSessionTabs.Controls.Add(btnDashTab);

            foreach (RemoteSessionControl ctrl in list)
            {
                RemoteSessionControl capCtrl = ctrl;
                bool isTabActive = (activeRemoteMachineId == capCtrl.MachineId);

                Panel tabPill = new Panel();
                tabPill.Height = 32;
                tabPill.BackColor = isTabActive ? Branding.Emerald : Branding.CardBg;
                tabPill.Margin = new Padding(0, 0, 6, 0);
                tabPill.Padding = new Padding(0);
                tabPill.BorderStyle = BorderStyle.FixedSingle;

                Button btnTab = new Button();
                btnTab.UseMnemonic = false;
                btnTab.Text = "●  " + capCtrl.MachineName;
                btnTab.FlatStyle = FlatStyle.Flat;
                btnTab.FlatAppearance.BorderSize = 0;
                btnTab.BackColor = tabPill.BackColor;
                btnTab.ForeColor = isTabActive ? Color.White : Branding.Muted;
                btnTab.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
                btnTab.AutoSize = true;
                btnTab.Height = 30;
                btnTab.Location = new Point(2, 0);
                btnTab.Padding = new Padding(8, 0, 6, 0);
                btnTab.Cursor = Cursors.Hand;
                btnTab.Click += delegate { ActivateRemoteTab(capCtrl.MachineId); };

                Button btnClose = new Button();
                btnClose.Text = "×";
                btnClose.FlatStyle = FlatStyle.Flat;
                btnClose.FlatAppearance.BorderSize = 0;
                btnClose.BackColor = tabPill.BackColor;
                btnClose.ForeColor = isTabActive ? Color.FromArgb(209, 213, 219) : Branding.Muted;
                btnClose.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
                btnClose.Width = 26;
                btnClose.Height = 30;
                btnClose.Cursor = Cursors.Hand;
                btnClose.Click += delegate { CloseRemoteSession(capCtrl); };

                tabPill.Controls.Add(btnTab);
                tabPill.Controls.Add(btnClose);
                int w = Math.Max(120, btnTab.PreferredSize.Width + 30);
                tabPill.Width = w;
                btnClose.Location = new Point(w - 28, 0);
                flowSessionTabs.Controls.Add(tabPill);
            }

            flowSessionTabs.ResumeLayout();
        }

        private void CloseRemoteSession(RemoteSessionControl ctrl)
        {
            if (ctrl == null) return;
            string id = ctrl.MachineId;
            ctrl.ShutdownSession();
            lock (openSessionsLock)
            {
                openSessions.Remove(id);
                openSessionOrder.Remove(id);
            }
            if (sessionHost.Controls.Contains(ctrl))
            {
                sessionHost.Controls.Remove(ctrl);
            }
            ctrl.Dispose();

            if (activeRemoteMachineId == id)
            {
                string nextId = null;
                lock (openSessionsLock)
                {
                    if (openSessionOrder.Count > 0) nextId = openSessionOrder[openSessionOrder.Count - 1];
                }
                if (!string.IsNullOrEmpty(nextId))
                {
                    ActivateRemoteTab(nextId);
                }
                else
                {
                    ShowDashboardArea();
                }
            }
            else
            {
                RefreshSessionTabsBar();
            }
        }

        private void CloseAllSessions()
        {
            List<RemoteSessionControl> list;
            lock (openSessionsLock)
            {
                list = new List<RemoteSessionControl>(openSessions.Values);
                openSessions.Clear();
                openSessionOrder.Clear();
            }
            activeRemoteMachineId = null;
            foreach (RemoteSessionControl ctrl in list)
            {
                try { ctrl.ShutdownSession(); } catch { }
                try { if (sessionHost != null && sessionHost.Controls.Contains(ctrl)) sessionHost.Controls.Remove(ctrl); } catch { }
                try { ctrl.Dispose(); } catch { }
            }
            if (hostInFullscreen) ApplyHostFullscreen(false);
            if (pnlSessionTabs != null && !pnlSessionTabs.IsDisposed) RefreshSessionTabsBar();
        }

        private void CheckServerStatus()
        {
            lblAuthError.Text = "";
            try
            {
                Dictionary<string, object> st = api.RequestJson("GET", "/api/auth/status", null);
                needsSetup = JsonHelper.GetBool(st, "needsSetup", false);
                ApplyAuthModeLabels();
            }
            catch (Exception ex)
            {
                if (!api.BaseUrl.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase) &&
                    !api.BaseUrl.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        ApiClient localApi = new ApiClient("http://localhost:3000");
                        Dictionary<string, object> stLocal = localApi.RequestJson("GET", "/api/auth/status", null);
                        api = localApi;
                        txtServerUrlBox.InnerBox.Text = "http://localhost:3000";
                        lnkToggleServer.Text = "Servidor: " + api.BaseUrl + "  (alterar)";
                        Branding.SaveServerUrl(api.BaseUrl);
                        needsSetup = JsonHelper.GetBool(stLocal, "needsSetup", false);
                        ApplyAuthModeLabels();
                        return;
                    }
                    catch { }
                }
                needsSetup = false;
                ApplyAuthModeLabels();
                pnlServerEdit.Visible = true;
                lblAuthError.Text = "Servidor não respondeu em " + api.BaseUrl + ": " + ex.Message;
                LayoutAuthCard();
            }
        }

        private void ApplyAuthModeLabels()
        {
            if (needsSetup)
            {
                lblAuthTitle.Text = "Configurar Administrador Inicial";
                lblAuthDesc.Text = "Defina a primeira conta de Administrador de TI para liberar o console vDesk.";
                btnAuthSubmit.Text = "Criar Administrador e Entrar  →";
            }
            else
            {
                lblAuthTitle.Text = "Entrar no Console";
                lblAuthDesc.Text = "Acesse com sua conta de Administrador de TI.";
                btnAuthSubmit.Text = "Entrar no Console  →";
            }
            LayoutAuthCard();
        }

        private void SubmitAuth()
        {
            lblAuthError.Text = "";
            LayoutAuthCard();
            string urlCandidate = txtServerUrlBox != null ? txtServerUrlBox.InnerBox.Text : api.BaseUrl;
            api = new ApiClient(urlCandidate);
            Branding.SaveServerUrl(api.BaseUrl);
            try
            {
                Dictionary<string, object> res;
                if (needsSetup)
                {
                    res = api.RequestJson("POST", "/api/auth/setup", new Dictionary<string, object> {
                        { "name", txtAuthNameBox.InnerBox.Text.Trim() },
                        { "email", txtAuthEmailBox.InnerBox.Text.Trim() },
                        { "password", txtAuthPassBox.InnerBox.Text }
                    });
                }
                else
                {
                    res = api.RequestJson("POST", "/api/auth/login", new Dictionary<string, object> {
                        { "email", txtAuthEmailBox.InnerBox.Text.Trim() },
                        { "password", txtAuthPassBox.InnerBox.Text }
                    });
                }

                api.Token = JsonHelper.GetStr(res, "token", "");
                currentAdmin = res.ContainsKey("admin") ? res["admin"] as Dictionary<string, object> : null;
                lblSidebarAdminName.Text = JsonHelper.GetStr(currentAdmin, "name", "Administrador TI");
                lblSidebarAdminEmail.Text = JsonHelper.GetStr(currentAdmin, "email", txtAuthEmailBox.InnerBox.Text.Trim());
                lblExeSub.Text = "Cada executável já embute automaticamente o endereço deste servidor (" + api.BaseUrl + ") — sem chave manual.";

                pnlAuth.Visible = false;
                pnlMain.Visible = true;
                LoadMachinesAndGroups();
                ConnectWebSocket();
                if (autoRefreshTimer != null) autoRefreshTimer.Start();
            }
            catch (Exception ex)
            {
                lblAuthError.Text = ex.Message;
                LayoutAuthCard();
            }
        }

        private void LoadMachinesAndGroups()
        {
            try
            {
                Dictionary<string, object> data = api.RequestJson("GET", "/api/machines", null);
                machines = JsonHelper.GetList(data, "machines");
                groups = JsonHelper.GetList(data, "groups");
                PopulateGroupCombos();
                RenderMachineCards();
                if (activeSection == "inventory") RenderInventoryTable();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Erro ao carregar estações: " + ex.Message, "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void RefreshMachinesSilentAsync()
        {
            if (isRefreshingSilent || !pnlMain.Visible || string.IsNullOrEmpty(api.Token)) return;
            // When WebSocket is connected, live machines:snapshot pushes eliminate HTTP polling flicker
            if (ws != null && ws.State == WebSocketState.Open) return;
            isRefreshingSilent = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    Dictionary<string, object> data = api.RequestJson("GET", "/api/machines", null);
                    List<Dictionary<string, object>> nextMachines = JsonHelper.GetList(data, "machines");
                    List<Dictionary<string, object>> nextGroups = JsonHelper.GetList(data, "groups");
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((MethodInvoker)delegate
                        {
                            machines = nextMachines;
                            groups = nextGroups;
                            PopulateGroupCombos();
                            RenderMachineCards();
                            if (activeSection == "inventory") RenderInventoryTable();
                        });
                    }
                }
                catch { }
                finally
                {
                    isRefreshingSilent = false;
                }
            });
        }

        private void PopulateGroupCombos()
        {
            List<string> nextNames = new List<string>();
            foreach (Dictionary<string, object> g in groups)
            {
                string nm = JsonHelper.GetStr(g, "name", "");
                if (!string.IsNullOrEmpty(nm)) nextNames.Add(nm);
            }

            bool same = (nextNames.Count == lastGroupNames.Count);
            if (same)
            {
                for (int i = 0; i < nextNames.Count; i++)
                {
                    if (nextNames[i] != lastGroupNames[i]) { same = false; break; }
                }
            }
            if (same && cmbFilterGroup.Items.Count > 0) return;

            lastGroupNames = nextNames;
            string prevFilter = cmbFilterGroup.SelectedItem != null ? Convert.ToString(cmbFilterGroup.SelectedItem) : "Todos os setores";
            string prevExe = cmbExeGroup.SelectedItem != null ? Convert.ToString(cmbExeGroup.SelectedItem) : null;
            cmbFilterGroup.Items.Clear();
            cmbFilterGroup.Items.Add("Todos os setores");
            cmbExeGroup.Items.Clear();
            foreach (string nm in nextNames)
            {
                cmbFilterGroup.Items.Add(nm);
                cmbExeGroup.Items.Add(nm);
            }
            if (cmbFilterGroup.Items.Contains(prevFilter)) cmbFilterGroup.SelectedItem = prevFilter;
            else cmbFilterGroup.SelectedIndex = 0;
            if (!string.IsNullOrEmpty(prevExe) && cmbExeGroup.Items.Contains(prevExe)) cmbExeGroup.SelectedItem = prevExe;
            else if (cmbExeGroup.Items.Count > 0 && cmbExeGroup.SelectedIndex < 0) cmbExeGroup.SelectedIndex = 0;
        }

        private static Bitmap DecodeThumbnailBitmap(string dataUrl)
        {
            if (string.IsNullOrEmpty(dataUrl)) return null;
            try
            {
                byte[] rawThumb = JsonHelper.DecodeDataUrlBytes(dataUrl);
                if (rawThumb != null && rawThumb.Length > 0)
                {
                    using (MemoryStream ms = new MemoryStream(rawThumb))
                    using (Image img = Image.FromStream(ms, false, false))
                    {
                        Bitmap b = new Bitmap(img.Width, img.Height, PixelFormat.Format32bppPArgb);
                        using (Graphics g = Graphics.FromImage(b))
                        {
                            g.CompositingMode = CompositingMode.SourceCopy;
                            g.DrawImageUnscaled(img, 0, 0);
                        }
                        return b;
                    }
                }
            }
            catch { }
            return null;
        }

        private static string FormatAccessCodeDisplay(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "--- --- ---";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < raw.Length; i++)
            {
                if (raw[i] >= '0' && raw[i] <= '9') sb.Append(raw[i]);
            }
            string d = sb.ToString();
            if (d.Length == 9) return d.Substring(0, 3) + " " + d.Substring(3, 3) + " " + d.Substring(6, 3);
            return string.IsNullOrEmpty(d) ? "--- --- ---" : d;
        }

        private void ApplyCardData(MachineCardRefs cr, Dictionary<string, object> m)
        {
            string id = JsonHelper.GetStr(m, "id", "");
            string accessCode = JsonHelper.GetStr(m, "accessCode", "");
            string alias = JsonHelper.GetStr(m, "alias", "");
            string host = JsonHelper.GetStr(m, "hostname", "PC");
            string display = string.IsNullOrEmpty(alias) ? host : alias;
            string grp = JsonHelper.GetStr(m, "groupName", "");
            string ip = JsonHelper.GetStr(m, "ipAddress", JsonHelper.GetStr(m, "ip", "-"));
            string user = JsonHelper.GetStr(m, "windowsUser", JsonHelper.GetStr(m, "currentUser", "-"));
            string status = JsonHelper.GetStr(m, "status", "offline");
            bool isOnline = status != "offline";
            bool locked = JsonHelper.GetBool(m, "locked", false);
            bool reqConsent = JsonHelper.GetBool(m, "requireConsent", false);
            string thumbDataUrl = JsonHelper.GetStr(m, "thumbnailDataUrl", JsonHelper.GetStr(m, "latestThumbnailBase64", ""));
            string thumbUpdatedAt = JsonHelper.GetStr(m, "thumbnailUpdatedAt", "");

            cr.MachineId = id;
            cr.AccessCode = accessCode;
            cr.DisplayName = display;
            cr.IsOnline = isOnline;
            cr.Locked = locked;
            cr.RequireConsent = reqConsent;
            cr.Monitors = JsonHelper.GetList(m, "monitors");

            if (cr.LblName.Text != display) cr.LblName.Text = display;

            string idLabelText = "ID " + FormatAccessCodeDisplay(accessCode);
            if (cr.LblAccessId != null && cr.LblAccessId.Text != idLabelText) cr.LblAccessId.Text = idLabelText;

            string stText = locked ? "BLOQUEADA" : (status == "in_session" ? "EM SESSÃO" : status.ToUpper());
            Color stColor = !isOnline ? Branding.Muted : (locked ? Color.FromArgb(248, 113, 113) : Branding.EmeraldLight);
            if (cr.LblStatus.Text != stText) cr.LblStatus.Text = stText;
            if (cr.LblStatus.ForeColor != stColor) cr.LblStatus.ForeColor = stColor;

            string metaText = user + " · " + ip + "\r\n" + grp + (reqConsent ? " · Pedir aceite" : "");
            if (cr.LblMeta.Text != metaText) cr.LblMeta.Text = metaText;

            string lockText = locked ? "Liberar" : "Bloquear";
            Color lockFg = locked ? Branding.EmeraldLight : Branding.TextPrimary;
            if (cr.BtnLock.Text != lockText) cr.BtnLock.Text = lockText;
            if (cr.BtnLock.Enabled != isOnline) cr.BtnLock.Enabled = isOnline;
            if (cr.BtnLock.ForeColor != lockFg) { cr.BtnLock.ForeColor = lockFg; cr.BtnLock.Invalidate(); }

            Color ctrlBg = isOnline ? Branding.Emerald : Branding.SurfaceBg;
            Color ctrlFg = isOnline ? Color.White : Branding.Muted;
            if (cr.BtnCtrl.Enabled != isOnline) cr.BtnCtrl.Enabled = isOnline;
            if (cr.BtnCtrl.FillColor != ctrlBg || cr.BtnCtrl.ForeColor != ctrlFg)
            {
                cr.BtnCtrl.FillColor = ctrlBg;
                cr.BtnCtrl.ForeColor = ctrlFg;
                cr.BtnCtrl.Invalidate();
            }

            if (!string.IsNullOrEmpty(thumbDataUrl) && (cr.Thumb.Image == null || (!string.IsNullOrEmpty(thumbUpdatedAt) && thumbUpdatedAt != cr.LastThumbUpdatedAt)))
            {
                cr.LastThumbUpdatedAt = thumbUpdatedAt;
                Bitmap nextBmp = DecodeThumbnailBitmap(thumbDataUrl);
                if (nextBmp != null)
                {
                    Image old = cr.Thumb.Image;
                    cr.Thumb.Image = nextBmp;
                    if (old != null) old.Dispose();
                }
            }
        }

        private void RenderMachineCards()
        {
            int totalCount = machines.Count;
            int onlineCount = 0;
            foreach (Dictionary<string, object> m in machines)
            {
                if (JsonHelper.GetStr(m, "status", "offline") != "offline") onlineCount++;
            }

            string sideText = onlineCount + "/" + totalCount + " online";
            if (lblSidebarOnlineCount.Text != sideText) lblSidebarOnlineCount.Text = sideText;
            string hdrText = onlineCount + " ativas · " + totalCount + " conectadas";
            if (lblHeaderStats.Text != hdrText) lblHeaderStats.Text = hdrText;
            string bulkText = "Bloquear (" + onlineCount + ")";
            if (btnLockBulk.Text != bulkText) btnLockBulk.Text = bulkText;
            bool hasOnline = onlineCount > 0;
            if (btnLockBulk.Enabled != hasOnline) btnLockBulk.Enabled = hasOnline;
            if (btnUnlockBulk.Enabled != hasOnline) btnUnlockBulk.Enabled = hasOnline;
            if (btnBroadcastMsg.Enabled != hasOnline) btnBroadcastMsg.Enabled = hasOnline;
            bool hasTotal = totalCount > 0;
            if (btnRefreshThumbs.Enabled != hasTotal) btnRefreshThumbs.Enabled = hasTotal;

            string q = (txtSearchMachineBox.InnerBox.Text ?? "").Trim().ToLower();
            string grpFilter = cmbFilterGroup.SelectedItem != null ? Convert.ToString(cmbFilterGroup.SelectedItem) : "Todos os setores";

            List<Dictionary<string, object>> filtered = new List<Dictionary<string, object>>();
            StringBuilder sigBuilder = new StringBuilder();
            foreach (Dictionary<string, object> m in machines)
            {
                string id = JsonHelper.GetStr(m, "id", "");
                string accessCode = JsonHelper.GetStr(m, "accessCode", "");
                string alias = JsonHelper.GetStr(m, "alias", "");
                string host = JsonHelper.GetStr(m, "hostname", "PC");
                string display = string.IsNullOrEmpty(alias) ? host : alias;
                string grp = JsonHelper.GetStr(m, "groupName", "");
                string ip = JsonHelper.GetStr(m, "ipAddress", JsonHelper.GetStr(m, "ip", "-"));
                string user = JsonHelper.GetStr(m, "windowsUser", JsonHelper.GetStr(m, "currentUser", "-"));
                string status = JsonHelper.GetStr(m, "status", "offline");
                bool isOnline = status != "offline";

                if (statusFilter == "online" && !isOnline) continue;
                if (statusFilter == "offline" && isOnline) continue;
                if (!string.IsNullOrEmpty(q) &&
                    !display.ToLower().Contains(q) &&
                    !host.ToLower().Contains(q) &&
                    !accessCode.Contains(q.Replace(" ", "")) &&
                    !ip.ToLower().Contains(q) &&
                    !user.ToLower().Contains(q) &&
                    !grp.ToLower().Contains(q))
                {
                    continue;
                }
                if (grpFilter != "Todos os setores" && grp != grpFilter) continue;

                filtered.Add(m);
                sigBuilder.Append(id).Append('|');
            }

            string nextSig = filtered.Count == 0
                ? ("EMPTY:" + (totalCount == 0 ? "0" : "FILTERED"))
                : sigBuilder.ToString();

            // Zero-flicker in-place update when the visible machine set hasn't changed
            if (nextSig == renderedCardsSignature)
            {
                if (filtered.Count > 0)
                {
                    bool allPresent = true;
                    foreach (Dictionary<string, object> m in filtered)
                    {
                        string id = JsonHelper.GetStr(m, "id", "");
                        MachineCardRefs existing;
                        if (string.IsNullOrEmpty(id) || !renderedCards.TryGetValue(id, out existing) || existing.Card.IsDisposed)
                        {
                            allPresent = false;
                            break;
                        }
                    }
                    if (allPresent)
                    {
                        foreach (Dictionary<string, object> m in filtered)
                        {
                            string id = JsonHelper.GetStr(m, "id", "");
                            ApplyCardData(renderedCards[id], m);
                        }
                        return;
                    }
                }
                else if (emptyGridOuter != null && !emptyGridOuter.IsDisposed)
                {
                    return;
                }
            }

            renderedCardsSignature = nextSig;
            pnlMachinesGrid.SuspendLayout();
            foreach (MachineCardRefs oldRef in renderedCards.Values)
            {
                try
                {
                    if (oldRef.Thumb != null && oldRef.Thumb.Image != null)
                    {
                        Image img = oldRef.Thumb.Image;
                        oldRef.Thumb.Image = null;
                        img.Dispose();
                    }
                }
                catch { }
            }
            pnlMachinesGrid.Controls.Clear();
            machineThumbBoxes.Clear();
            renderedCards.Clear();
            emptyGridOuter = null;
            emptyGridCard = null;

            foreach (Dictionary<string, object> m in filtered)
            {
                string id = JsonHelper.GetStr(m, "id", "");
                RoundedPanel card = new RoundedPanel();
                card.FillColor = Branding.CardBg;
                card.StrokeColor = Branding.Border;
                card.CornerRadius = 10;
                card.Width = 296;
                card.Height = 296;
                card.Margin = new Padding(0, 0, 14, 14);

                DoubleBufferedPictureBox pb = new DoubleBufferedPictureBox();
                pb.Location = new Point(10, 10);
                pb.Width = 276;
                pb.Height = 148;
                pb.BackColor = Color.FromArgb(8, 10, 14);
                pb.TabStop = false;
                if (!string.IsNullOrEmpty(id))
                {
                    machineThumbBoxes[id] = pb;
                }
                card.Controls.Add(pb);

                Label lblName = new Label();
                lblName.UseMnemonic = false;
                lblName.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
                lblName.ForeColor = Branding.Dark;
                lblName.AutoSize = false;
                lblName.Width = 180;
                lblName.Height = 20;
                lblName.Location = new Point(12, 164);
                card.Controls.Add(lblName);

                Label lblSt = new Label();
                lblSt.UseMnemonic = false;
                lblSt.Font = new Font("Segoe UI", 7.5f, FontStyle.Bold);
                lblSt.AutoSize = false;
                lblSt.Width = 92;
                lblSt.Height = 18;
                lblSt.TextAlign = ContentAlignment.MiddleRight;
                lblSt.Location = new Point(192, 165);
                card.Controls.Add(lblSt);

                Label lblAccess = new Label();
                lblAccess.UseMnemonic = false;
                lblAccess.Font = new Font("Consolas", 9f, FontStyle.Bold);
                lblAccess.ForeColor = Branding.EmeraldLight;
                lblAccess.AutoSize = false;
                lblAccess.Width = 272;
                lblAccess.Height = 18;
                lblAccess.Location = new Point(12, 186);
                lblAccess.Cursor = Cursors.Hand;
                card.Controls.Add(lblAccess);

                Label lblMeta = new Label();
                lblMeta.UseMnemonic = false;
                lblMeta.ForeColor = Branding.Muted;
                lblMeta.Font = new Font("Segoe UI", 8.5f);
                lblMeta.AutoSize = false;
                lblMeta.Width = 272;
                lblMeta.Height = 34;
                lblMeta.Location = new Point(12, 206);
                card.Controls.Add(lblMeta);

                MachineCardRefs cr = new MachineCardRefs();
                cr.Card = card;
                cr.Thumb = pb;
                cr.LblName = lblName;
                cr.LblStatus = lblSt;
                cr.LblAccessId = lblAccess;
                cr.LblMeta = lblMeta;

                lblAccess.Click += delegate
                {
                    if (!string.IsNullOrEmpty(cr.AccessCode))
                    {
                        try
                        {
                            Clipboard.SetText(FormatAccessCodeDisplay(cr.AccessCode));
                            lblAccess.Text = "ID copiado: " + FormatAccessCodeDisplay(cr.AccessCode);
                        }
                        catch { }
                    }
                };

                RoundedActionButton btnLock = new RoundedActionButton();
                btnLock.FillColor = Branding.SurfaceBg;
                btnLock.StrokeColor = Branding.Border;
                btnLock.Location = new Point(12, 248);
                btnLock.Width = 108;
                btnLock.Height = 34;
                btnLock.Click += delegate
                {
                    SendWs(new Dictionary<string, object> {
                        { "type", "admin:batch_action" },
                        { "machineIds", new string[] { cr.MachineId } },
                        { "action", cr.Locked ? "unlock" : "lock" }
                    });
                };
                card.Controls.Add(btnLock);
                cr.BtnLock = btnLock;

                RoundedActionButton btnCtrl = new RoundedActionButton();
                btnCtrl.Text = "Acessar  →";
                btnCtrl.HoverColor = Branding.RedHover;
                btnCtrl.StrokeColor = Color.Empty;
                btnCtrl.Location = new Point(128, 248);
                btnCtrl.Width = 156;
                btnCtrl.Height = 34;
                btnCtrl.Click += delegate { OpenRemoteSession(cr.MachineId, cr.DisplayName, cr.Locked, cr.Monitors, cr.RequireConsent || askPermissionOnConnect); };
                card.Controls.Add(btnCtrl);
                cr.BtnCtrl = btnCtrl;

                ApplyCardData(cr, m);
                if (!string.IsNullOrEmpty(id))
                {
                    renderedCards[id] = cr;
                }
                pnlMachinesGrid.Controls.Add(card);
            }

            if (filtered.Count == 0)
            {
                emptyGridOuter = new Panel();
                emptyGridOuter.Width = Math.Max(540, pnlMachinesGrid.ClientSize.Width - 10);
                emptyGridOuter.Height = 290;
                emptyGridOuter.BackColor = Branding.Bg;

                emptyGridCard = new RoundedPanel();
                emptyGridCard.FillColor = Branding.CardBg;
                emptyGridCard.StrokeColor = Branding.Border;
                emptyGridCard.CornerRadius = 12;
                emptyGridCard.Width = Math.Min(540, emptyGridOuter.Width - 20);
                emptyGridCard.Height = 248;
                emptyGridCard.Location = new Point((emptyGridOuter.Width - emptyGridCard.Width) / 2, 16);
                emptyGridCard.Paint += delegate(object s, PaintEventArgs e)
                {
                    int bx = (emptyGridCard.Width - 44) / 2;
                    using (SolidBrush bg = new SolidBrush(Color.FromArgb(14, 52, 42)))
                    {
                        Branding.FillRoundRect(e.Graphics, bg, new Rectangle(bx, 34, 44, 44), 10);
                    }
                    Branding.PaintVectorIcon(e.Graphics, "monitor", bx + 11f, 45f, 22f, Branding.Red);
                };

                Label lblEmptyT = new Label();
                lblEmptyT.Text = totalCount == 0
                    ? "Nenhuma estação conectada ainda"
                    : "Nenhum computador encontrado com esse filtro";
                lblEmptyT.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
                lblEmptyT.ForeColor = Branding.Dark;
                lblEmptyT.AutoSize = false;
                lblEmptyT.TextAlign = ContentAlignment.MiddleCenter;
                lblEmptyT.Width = emptyGridCard.Width - 40;
                lblEmptyT.Height = 26;
                lblEmptyT.Location = new Point(20, 92);
                emptyGridCard.Controls.Add(lblEmptyT);

                Label lblEmptyS = new Label();
                lblEmptyS.Text = totalCount == 0
                    ? "Baixe e execute o vDesk nos computadores da empresa para que apareçam automaticamente aqui — sem precisar inserir chaves ou IP."
                    : "Limpe a busca ou troque o filtro para visualizar todas as estações.";
                lblEmptyS.ForeColor = Branding.Muted;
                lblEmptyS.Font = new Font("Segoe UI", 9f);
                lblEmptyS.AutoSize = false;
                lblEmptyS.TextAlign = ContentAlignment.TopCenter;
                lblEmptyS.Width = emptyGridCard.Width - 76;
                lblEmptyS.Height = 42;
                lblEmptyS.Location = new Point(38, 124);
                emptyGridCard.Controls.Add(lblEmptyS);

                RoundedActionButton btnGoExe = new RoundedActionButton();
                btnGoExe.Text = "+  Baixar vDesk para Estações";
                btnGoExe.FillColor = Branding.Red;
                btnGoExe.HoverColor = Branding.RedHover;
                btnGoExe.StrokeColor = Color.Empty;
                btnGoExe.ForeColor = Color.White;
                btnGoExe.Width = 236;
                btnGoExe.Height = 38;
                btnGoExe.Location = new Point((emptyGridCard.Width - btnGoExe.Width) / 2, 178);
                btnGoExe.Click += delegate { SwitchSection("download"); };
                emptyGridCard.Controls.Add(btnGoExe);

                emptyGridOuter.Controls.Add(emptyGridCard);
                pnlMachinesGrid.Controls.Add(emptyGridOuter);
            }

            pnlMachinesGrid.ResumeLayout();
        }

        private void UpdateConsentToggleAppearance()
        {
            if (btnConsentToggle == null) return;
            if (askPermissionOnConnect)
            {
                btnConsentToggle.Text = "Pedir Permissão: Sim";
                btnConsentToggle.FillColor = Color.FromArgb(46, 36, 14);
                btnConsentToggle.HoverColor = Color.FromArgb(62, 48, 18);
                btnConsentToggle.StrokeColor = Color.FromArgb(180, 118, 16);
                btnConsentToggle.ForeColor = Color.FromArgb(252, 211, 77);
            }
            else
            {
                btnConsentToggle.Text = "Pedir Permissão: Não";
                btnConsentToggle.FillColor = Branding.SurfaceBg;
                btnConsentToggle.HoverColor = Color.FromArgb(36, 42, 54);
                btnConsentToggle.StrokeColor = Branding.Border;
                btnConsentToggle.ForeColor = Branding.TextPrimary;
            }
            btnConsentToggle.Invalidate();
        }

        private void RenderInventoryTable()
        {
            if (dgvInventory == null) return;
            dgvInventory.Rows.Clear();
            foreach (Dictionary<string, object> m in machines)
            {
                string id = JsonHelper.GetStr(m, "id", "");
                string accessCode = FormatAccessCodeDisplay(JsonHelper.GetStr(m, "accessCode", ""));
                string alias = JsonHelper.GetStr(m, "alias", "");
                string host = JsonHelper.GetStr(m, "hostname", "PC");
                string display = string.IsNullOrEmpty(alias) ? host : alias + " (" + host + ")";
                string user = JsonHelper.GetStr(m, "windowsUser", "-");
                string ip = JsonHelper.GetStr(m, "ipAddress", "-");
                string grp = JsonHelper.GetStr(m, "groupName", "-");
                bool reqConsent = JsonHelper.GetBool(m, "requireConsent", false);
                string consentLabel = reqConsent ? "Pedir Aceite" : "Direto";
                string st = JsonHelper.GetStr(m, "status", "offline");
                bool locked = JsonHelper.GetBool(m, "locked", false);
                string stLabel = locked ? "Bloqueada" : (st == "in_session" ? "Em Sessão" : (st == "online" ? "Online" : "Offline"));
                int rIdx = dgvInventory.Rows.Add(display, accessCode, user, ip, grp, consentLabel, stLabel);
                dgvInventory.Rows[rIdx].Tag = id;
            }
        }

        private void ConnectByAccessCode()
        {
            if (txtDirectIdBox == null) return;
            string raw = (txtDirectIdBox.InnerBox.Text ?? "").Trim();
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < raw.Length; i++)
            {
                if (raw[i] >= '0' && raw[i] <= '9') sb.Append(raw[i]);
            }
            string digits = sb.ToString();
            if (string.IsNullOrEmpty(raw) || (digits.Length != 9 && !raw.StartsWith("wks-")))
            {
                ShowDirectConnectStatus("Digite os 9 dígitos do ID de acesso (ex.: 482 915 037).", true);
                return;
            }
            string queryKey = digits.Length == 9 ? digits : raw;

            Dictionary<string, object> localMatch = null;
            foreach (Dictionary<string, object> m in machines)
            {
                if (JsonHelper.GetStr(m, "accessCode", "") == queryKey || JsonHelper.GetStr(m, "id", "") == queryKey)
                {
                    localMatch = m;
                    break;
                }
            }
            if (localMatch != null && JsonHelper.GetStr(localMatch, "status", "offline") != "offline")
            {
                txtDirectIdBox.InnerBox.Text = "";
                ShowDirectConnectStatus("Digite o ID de 9 dígitos exibido na estação remota (estilo AnyDesk)", false);
                string mid = JsonHelper.GetStr(localMatch, "id", "");
                string alias = JsonHelper.GetStr(localMatch, "alias", "");
                string host = JsonHelper.GetStr(localMatch, "hostname", "PC");
                bool reqConsent = JsonHelper.GetBool(localMatch, "requireConsent", false) || askPermissionOnConnect;
                OpenRemoteSession(mid, string.IsNullOrEmpty(alias) ? host : alias, JsonHelper.GetBool(localMatch, "locked", false), JsonHelper.GetList(localMatch, "monitors"), reqConsent);
                return;
            }

            if (btnDirectConnect != null) btnDirectConnect.Enabled = false;
            ShowDirectConnectStatus("Localizando estação " + FormatAccessCodeDisplay(queryKey) + "...", false);

            Thread t = new Thread(delegate()
            {
                Dictionary<string, object> found = null;
                string errMsg = null;
                try
                {
                    Dictionary<string, object> resp = api.RequestJson("GET", "/api/machines/by-code/" + Uri.EscapeDataString(queryKey), null);
                    if (resp != null && resp.ContainsKey("machine") && resp["machine"] is Dictionary<string, object>)
                    {
                        found = (Dictionary<string, object>)resp["machine"];
                    }
                }
                catch (Exception ex)
                {
                    errMsg = ex.Message;
                }

                if (!IsDisposed && IsHandleCreated)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        if (btnDirectConnect != null) btnDirectConnect.Enabled = true;
                        if (found == null)
                        {
                            ShowDirectConnectStatus(string.IsNullOrEmpty(errMsg) ? "Nenhuma estação encontrada com este ID." : errMsg, true);
                            return;
                        }
                        if (JsonHelper.GetStr(found, "status", "offline") == "offline")
                        {
                            ShowDirectConnectStatus("Estação " + JsonHelper.GetStr(found, "hostname", queryKey) + " está offline no momento.", true);
                            return;
                        }
                        txtDirectIdBox.InnerBox.Text = "";
                        ShowDirectConnectStatus("Digite o ID de 9 dígitos exibido na estação remota (estilo AnyDesk)", false);
                        string mid = JsonHelper.GetStr(found, "id", "");
                        string alias = JsonHelper.GetStr(found, "alias", "");
                        string host = JsonHelper.GetStr(found, "hostname", "PC");
                        bool reqConsent = JsonHelper.GetBool(found, "requireConsent", false) || askPermissionOnConnect;
                        OpenRemoteSession(mid, string.IsNullOrEmpty(alias) ? host : alias, JsonHelper.GetBool(found, "locked", false), JsonHelper.GetList(found, "monitors"), reqConsent);
                    });
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void ShowDirectConnectStatus(string msg, bool isError)
        {
            if (lblDirectHint == null || lblDirectHint.IsDisposed) return;
            lblDirectHint.Text = msg;
            lblDirectHint.ForeColor = isError ? Color.FromArgb(252, 165, 165) : Branding.Muted;
        }

        private Dictionary<string, object> FindMachineById(string id)
        {
            foreach (Dictionary<string, object> m in machines)
            {
                if (JsonHelper.GetStr(m, "id", "") == id) return m;
            }
            return null;
        }

        private void AccessSelectedInventoryMachine()
        {
            if (dgvInventory.SelectedRows.Count == 0) return;
            string id = Convert.ToString(dgvInventory.SelectedRows[0].Tag);
            Dictionary<string, object> m = FindMachineById(id);
            if (m == null) return;
            if (JsonHelper.GetStr(m, "status", "offline") == "offline")
            {
                MessageBox.Show("Esta estação está offline no momento.", "Estações", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string alias = JsonHelper.GetStr(m, "alias", "");
            string host = JsonHelper.GetStr(m, "hostname", "PC");
            bool reqConsent = JsonHelper.GetBool(m, "requireConsent", false) || askPermissionOnConnect;
            OpenRemoteSession(id, string.IsNullOrEmpty(alias) ? host : alias, JsonHelper.GetBool(m, "locked", false), JsonHelper.GetList(m, "monitors"), reqConsent);
        }

        private void ToggleConsentSelectedInventoryMachine()
        {
            if (dgvInventory.SelectedRows.Count == 0) return;
            string id = Convert.ToString(dgvInventory.SelectedRows[0].Tag);
            Dictionary<string, object> m = FindMachineById(id);
            if (m == null) return;
            bool nextVal = !JsonHelper.GetBool(m, "requireConsent", false);
            try
            {
                api.RequestJson("PATCH", "/api/machines/" + id, new Dictionary<string, object> { { "requireConsent", nextVal } });
                LoadMachinesAndGroups();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "Estações", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void RenameSelectedInventoryMachine()
        {
            if (dgvInventory.SelectedRows.Count == 0) return;
            string id = Convert.ToString(dgvInventory.SelectedRows[0].Tag);
            Dictionary<string, object> m = FindMachineById(id);
            if (m == null) return;
            string nextAlias = PromptDialog.Show("Apelido da Estação", "Nome amigável para " + JsonHelper.GetStr(m, "hostname", "PC") + ":", JsonHelper.GetStr(m, "alias", ""));
            if (nextAlias == null) return;
            try
            {
                api.RequestJson("PATCH", "/api/machines/" + id, new Dictionary<string, object> { { "alias", nextAlias.Trim() } });
                LoadMachinesAndGroups();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "Estações", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void ToggleLockSelectedInventoryMachine()
        {
            if (dgvInventory.SelectedRows.Count == 0) return;
            string id = Convert.ToString(dgvInventory.SelectedRows[0].Tag);
            Dictionary<string, object> m = FindMachineById(id);
            if (m == null || JsonHelper.GetStr(m, "status", "offline") == "offline") return;
            bool locked = JsonHelper.GetBool(m, "locked", false);
            SendWs(new Dictionary<string, object> {
                { "type", "admin:batch_action" },
                { "machineIds", new string[] { id } },
                { "action", locked ? "unlock" : "lock" }
            });
        }

        private void DeleteSelectedInventoryMachine()
        {
            if (dgvInventory.SelectedRows.Count == 0) return;
            string id = Convert.ToString(dgvInventory.SelectedRows[0].Tag);
            Dictionary<string, object> m = FindMachineById(id);
            if (m == null) return;
            if (MessageBox.Show("Remover estação " + JsonHelper.GetStr(m, "hostname", id) + " do inventário?", "Remover Estação", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
            try
            {
                api.RequestJson("DELETE", "/api/machines/" + id, null);
                LoadMachinesAndGroups();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "Estações", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OpenRemoteSession(string machineId, string machineName, bool locked, List<Dictionary<string, object>> mons, bool requireConsent)
        {
            RemoteSessionControl existing = null;
            lock (openSessionsLock)
            {
                openSessions.TryGetValue(machineId, out existing);
            }
            if (existing != null && !existing.IsDisposed)
            {
                ActivateRemoteTab(machineId);
                return;
            }

            RemoteSessionControl ctrl = new RemoteSessionControl(
                machineId,
                machineName,
                locked,
                mons,
                requireConsent,
                SendWs,
                CloseRemoteSession,
                ApplyHostFullscreen
            );

            lock (openSessionsLock)
            {
                openSessions[machineId] = ctrl;
                if (!openSessionOrder.Contains(machineId)) openSessionOrder.Add(machineId);
            }
            sessionHost.Controls.Add(ctrl);
            ActivateRemoteTab(machineId);
            ctrl.StartOrResumeSession();
        }

        private void BatchAction(string action, string message)
        {
            List<string> ids = new List<string>();
            foreach (Dictionary<string, object> m in machines)
            {
                if (JsonHelper.GetStr(m, "status", "offline") != "offline")
                {
                    ids.Add(JsonHelper.GetStr(m, "id", ""));
                }
            }
            if (ids.Count == 0) return;
            Dictionary<string, object> payload = new Dictionary<string, object> {
                { "type", "admin:batch_action" },
                { "machineIds", ids },
                { "action", action }
            };
            if (!string.IsNullOrEmpty(message)) payload["message"] = message;
            SendWs(payload);
        }

        private void LoadNetworkDevices()
        {
            try
            {
                Dictionary<string, object> res = api.RequestJson("GET", "/api/network/devices", null);
                dgvNetwork.Rows.Clear();
                foreach (Dictionary<string, object> d in JsonHelper.GetList(res, "devices"))
                {
                    string agStatus = JsonHelper.GetStr(d, "agentStatus", "no_agent");
                    string agLabel = "Não instalado";
                    if (agStatus == "agent_online") agLabel = "Online (Conectado)";
                    else if (agStatus == "agent_in_session") agLabel = "Em sessão";
                    else if (agStatus == "agent_offline") agLabel = "Offline (Instalado)";

                    string mid = JsonHelper.GetStr(d, "machineId", "");
                    string rawCode = JsonHelper.GetStr(d, "accessCode", "");
                    if (string.IsNullOrEmpty(rawCode) && !string.IsNullOrEmpty(mid))
                    {
                        Dictionary<string, object> matched = FindMachineById(mid);
                        if (matched != null) rawCode = JsonHelper.GetStr(matched, "accessCode", "");
                    }
                    string codeLabel = (agStatus != "no_agent" && !string.IsNullOrEmpty(rawCode))
                        ? FormatAccessCodeDisplay(rawCode)
                        : "—";

                    int rIdx = dgvNetwork.Rows.Add(
                        JsonHelper.GetStr(d, "ipAddress", JsonHelper.GetStr(d, "ip", "")),
                        JsonHelper.GetStr(d, "hostname", ""),
                        codeLabel,
                        JsonHelper.GetStr(d, "macAddress", JsonHelper.GetStr(d, "mac", "")),
                        agLabel
                    );
                    dgvNetwork.Rows[rIdx].Tag = mid;
                }
                lblNetCount.Text = dgvNetwork.Rows.Count + " dispositivos encontrados na tabela ARP / rede local";
            }
            catch { }
        }

        private void ScanNetwork()
        {
            try
            {
                api.RequestJson("POST", "/api/network/scan", new Dictionary<string, object>());
                LoadNetworkDevices();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Erro ao varrer rede: " + ex.Message, "Rede", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void LoadAdmins()
        {
            try
            {
                Dictionary<string, object> res = api.RequestJson("GET", "/api/admins", null);
                dgvAdmins.Rows.Clear();
                foreach (Dictionary<string, object> a in JsonHelper.GetList(res, "admins"))
                {
                    dgvAdmins.Rows.Add(
                        JsonHelper.GetStr(a, "name", ""),
                        JsonHelper.GetStr(a, "email", ""),
                        JsonHelper.GetBool(a, "active", true) ? "Ativo" : "Inativo"
                    );
                }
            }
            catch { }
        }

        private void CreateAdminDialog()
        {
            string name = PromptDialog.Show("Novo Administrador", "Nome completo:", "");
            if (string.IsNullOrWhiteSpace(name)) return;
            string email = PromptDialog.Show("Novo Administrador", "E-mail corporativo:", "");
            if (string.IsNullOrWhiteSpace(email)) return;
            string pass = PromptDialog.Show("Novo Administrador", "Senha (mínimo 8 caracteres):", "");
            if (string.IsNullOrWhiteSpace(pass) || pass.Length < 8)
            {
                MessageBox.Show("Senha deve ter no mínimo 8 caracteres.", "Equipe TI", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            try
            {
                api.RequestJson("POST", "/api/admins", new Dictionary<string, object> {
                    { "name", name.Trim() }, { "email", email.Trim() }, { "password", pass }
                });
                LoadAdmins();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "Equipe TI", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void DownloadExeToDisk(string endpoint, string defaultFileName)
        {
            try
            {
                byte[] bytes = api.DownloadBytes(endpoint);
                using (SaveFileDialog sfd = new SaveFileDialog())
                {
                    sfd.FileName = defaultFileName;
                    sfd.Filter = "Executável Windows (*.exe)|*.exe";
                    if (sfd.ShowDialog() == DialogResult.OK)
                    {
                        File.WriteAllBytes(sfd.FileName, bytes);
                        MessageBox.Show("Arquivo salvo com sucesso:\n" + sfd.FileName, "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("Erro ao gerar executável: " + ex.Message, "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void ConnectWebSocket()
        {
            CloseWebSocket();
            wsCts = new CancellationTokenSource();
            CancellationToken token = wsCts.Token;
            Thread t = new Thread(delegate()
            {
                while (!token.IsCancellationRequested && !string.IsNullOrEmpty(api.Token))
                {
                    ClientWebSocket localWs = null;
                    try
                    {
                        localWs = new ClientWebSocket();
                        localWs.Options.KeepAliveInterval = TimeSpan.FromSeconds(15);
                        try { localWs.Options.SetBuffer(262144, 65536); } catch { }
                        localWs.ConnectAsync(new Uri(api.BuildWsUrl()), token).Wait();

                        lock (wsQueueLock)
                        {
                            wsHighQueue.Clear();
                            wsNormalQueue.Clear();
                        }

                        byte[] authBytes = Encoding.UTF8.GetBytes(JsonHelper.Serialize(new Dictionary<string, object> {
                            { "type", "admin:auth" },
                            { "token", api.Token },
                            { "binaryFrames", true }
                        }));
                        localWs.SendAsync(new ArraySegment<byte>(authBytes), WebSocketMessageType.Text, true, token).Wait();

                        ws = localWs;
                        try { wsSendSignal.Set(); } catch { }

                        byte[] buf = new byte[262144];
                        MemoryStream ms = new MemoryStream(524288);
                        while (localWs.State == WebSocketState.Open && !token.IsCancellationRequested)
                        {
                            ms.SetLength(0);
                            WebSocketReceiveResult res;
                            do
                            {
                                res = localWs.ReceiveAsync(new ArraySegment<byte>(buf), token).Result;
                                if (res.MessageType == WebSocketMessageType.Close) break;
                                ms.Write(buf, 0, res.Count);
                            } while (!res.EndOfMessage);

                            if (res.MessageType == WebSocketMessageType.Close) break;

                            if (res.MessageType == WebSocketMessageType.Binary)
                            {
                                int totalLen = (int)ms.Length;
                                byte[] pkt = ms.GetBuffer();
                                if (totalLen > 23 && pkt[0] == 0x41 && pkt[1] == 0x4C && pkt[2] == 0x46 && (pkt[3] == 0x31 || pkt[3] == 0x32))
                                {
                                    bool isDelta = (pkt[3] == 0x32);
                                    int hdrLen = isDelta ? 39 : 23;
                                    if (totalLen > hdrLen)
                                    {
                                        int idLen = BitConverter.ToUInt16(pkt, 5);
                                        int jpegOff = hdrLen + idLen;
                                        if (jpegOff < totalLen)
                                        {
                                            int frameMon = pkt[4];
                                            int fw = BitConverter.ToInt32(pkt, 7);
                                            int fh = BitConverter.ToInt32(pkt, 11);
                                            double fts = BitConverter.ToDouble(pkt, 15);
                                            int rx = isDelta ? BitConverter.ToInt32(pkt, 23) : 0;
                                            int ry = isDelta ? BitConverter.ToInt32(pkt, 27) : 0;
                                            int rw = isDelta ? BitConverter.ToInt32(pkt, 31) : fw;
                                            int rh = isDelta ? BitConverter.ToInt32(pkt, 35) : fh;
                                            string fId = Encoding.UTF8.GetString(pkt, hdrLen, idLen);
                                            RemoteSessionControl targetCtrl = null;
                                            lock (openSessionsLock)
                                            {
                                                openSessions.TryGetValue(fId, out targetCtrl);
                                            }
                                            if (targetCtrl != null && !targetCtrl.IsDisposed && frameMon == targetCtrl.ActiveMonitorIndex)
                                            {
                                                int jpegLen = totalLen - jpegOff;
                                                byte[] jpegCopy = new byte[jpegLen];
                                                Buffer.BlockCopy(pkt, jpegOff, jpegCopy, 0, jpegLen);
                                                targetCtrl.EnqueueBinaryFrame(jpegCopy, fw, fh, rx, ry, rw, rh, !isDelta, fts);
                                            }
                                        }
                                    }
                                }
                                continue;
                            }

                            string text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
                            Dictionary<string, object> msg = JsonHelper.DeserializeDict(text);
                            string type = JsonHelper.GetStr(msg, "type", "");
                            if (type == "session:frame")
                            {
                                Dictionary<string, object> frame = msg.ContainsKey("frame") ? (msg["frame"] as Dictionary<string, object>) : null;
                                if (frame == null) frame = msg;
                                string fId = JsonHelper.GetStr(frame, "machineId", "");
                                string dataUrl = JsonHelper.GetStr(frame, "dataUrl", "");
                                int fw = JsonHelper.GetInt(frame, "width", 0);
                                int fh = JsonHelper.GetInt(frame, "height", 0);
                                RemoteSessionControl targetCtrl = null;
                                lock (openSessionsLock)
                                {
                                    openSessions.TryGetValue(fId, out targetCtrl);
                                }
                                if (targetCtrl != null && !targetCtrl.IsDisposed)
                                {
                                    targetCtrl.EnqueueFrame(dataUrl, fw, fh);
                                }
                                continue;
                            }
                            if (!IsDisposed && IsHandleCreated)
                            {
                                BeginInvoke((MethodInvoker)delegate { HandleIncomingWsDict(type, msg); });
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        if (ws == localWs) ws = null;
                        try { if (localWs != null) localWs.Dispose(); } catch { }
                    }
                    if (!token.IsCancellationRequested) Thread.Sleep(2500);
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void CloseWebSocket()
        {
            try { if (wsCts != null) wsCts.Cancel(); } catch { }
            try { if (ws != null) ws.Dispose(); } catch { }
            ws = null;
        }

        private void HandleIncomingWsDict(string type, Dictionary<string, object> msg)
        {
            if (type == "server:auth_ok" || type == "machines:snapshot")
            {
                machines = JsonHelper.GetList(msg, "machines");
                if (string.IsNullOrEmpty(activeRemoteMachineId))
                {
                    RenderMachineCards();
                    if (activeSection == "inventory") RenderInventoryTable();
                }

                foreach (Dictionary<string, object> m in machines)
                {
                    string mId = JsonHelper.GetStr(m, "id", "");
                    RemoteSessionControl ctrl = null;
                    lock (openSessionsLock)
                    {
                        openSessions.TryGetValue(mId, out ctrl);
                    }
                    if (ctrl != null && !ctrl.IsDisposed)
                    {
                        ctrl.SyncLockState(JsonHelper.GetBool(m, "locked", false));
                        ctrl.UpdateMonitorsSnapshot(JsonHelper.GetList(m, "monitors"));
                        if (type == "server:auth_ok")
                        {
                            ctrl.ResetFrameSyncOnReconnect();
                            // Re-attach preserved monitor & quality after WS reconnect
                            SendWs(new Dictionary<string, object> {
                                { "type", "admin:session_start" },
                                { "machineId", ctrl.MachineId },
                                { "monitorIndex", ctrl.ActiveMonitorIndex },
                                { "quality", ctrl.ActiveQuality },
                                { "requireConsent", ctrl.RequireConsent }
                            });
                        }
                    }
                }
                return;
            }
            if (type == "machine:thumbnail")
            {
                string mId = JsonHelper.GetStr(msg, "machineId", "");
                string dataUrl = JsonHelper.GetStr(msg, "dataUrl", "");
                string updatedAt = JsonHelper.GetStr(msg, "updatedAt", "");
                foreach (Dictionary<string, object> m in machines)
                {
                    if (JsonHelper.GetStr(m, "id", "") == mId)
                    {
                        m["thumbnailDataUrl"] = dataUrl;
                        m["thumbnailUpdatedAt"] = updatedAt;
                        break;
                    }
                }
                DoubleBufferedPictureBox pb;
                if (!string.IsNullOrEmpty(mId) && machineThumbBoxes.TryGetValue(mId, out pb) && pb != null && !pb.IsDisposed && !string.IsNullOrEmpty(dataUrl))
                {
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try
                        {
                            byte[] raw = JsonHelper.DecodeDataUrlBytes(dataUrl);
                            if (raw != null && raw.Length > 0)
                            {
                                Bitmap thumbBmp = null;
                                using (MemoryStream ms = new MemoryStream(raw))
                                using (Image img = Image.FromStream(ms, false, false))
                                {
                                    thumbBmp = new Bitmap(img.Width, img.Height, PixelFormat.Format32bppPArgb);
                                    using (Graphics g = Graphics.FromImage(thumbBmp))
                                    {
                                        g.CompositingMode = CompositingMode.SourceCopy;
                                        g.DrawImageUnscaled(img, 0, 0);
                                    }
                                }
                                if (thumbBmp != null && !pb.IsDisposed && pb.IsHandleCreated)
                                {
                                    pb.BeginInvoke((MethodInvoker)delegate
                                    {
                                        if (pb.IsDisposed) { thumbBmp.Dispose(); return; }
                                        Image old = pb.Image;
                                        pb.Image = thumbBmp;
                                        if (old != null) old.Dispose();
                                    });
                                }
                            }
                        }
                        catch { }
                    });
                }
                return;
            }
            List<RemoteSessionControl> snapshot;
            lock (openSessionsLock)
            {
                snapshot = new List<RemoteSessionControl>(openSessions.Values);
            }
            foreach (RemoteSessionControl ctrl in snapshot)
            {
                if (!ctrl.IsDisposed) ctrl.HandleWsEvent(type, msg);
            }
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            try
            {
                ServicePointManager.UseNagleAlgorithm = false;
                ServicePointManager.DefaultConnectionLimit = 16;
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)(3072 | 768 | 192);
            }
            catch { }

            string defaultUrl = "http://localhost:3000";
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("vdesk.desktop.config.json"))
                {
                    if (s != null)
                    {
                        using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                        {
                            Dictionary<string, object> cfg = JsonHelper.DeserializeDict(sr.ReadToEnd());
                            string u = JsonHelper.GetStr(cfg, "serverUrl", "");
                            if (!string.IsNullOrEmpty(u)) defaultUrl = u;
                        }
                    }
                }
            }
            catch { }

            Branding.SyncInstalledExeIfPresent();

            foreach (string a in args)
            {
                if (a.Equals("--install-shortcut", StringComparison.OrdinalIgnoreCase))
                {
                    try { Branding.CreateDesktopAndStartShortcuts(); } catch { }
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainDesktopForm(defaultUrl));
            return 0;
        }
    }
}
