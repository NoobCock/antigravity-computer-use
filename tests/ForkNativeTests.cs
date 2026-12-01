using System;
using System.Drawing;
using System.IO;
using Axon;

internal static class ForkNativeTests {
    static int count;
    static void Check(bool ok, string name) {
        if (!ok) throw new Exception(name);
        count++;
        Console.WriteLine("PASS " + name);
    }

    static int Main(string[] args) {
        try {
            string dir = args[0];
            string approvalFile = Path.Combine(dir, "guardian-approvals.json");
            double now = 1800000000;
            if (File.Exists(approvalFile)) File.Delete(approvalFile);

            // 1. ApprovalMemory permanent takeover persistence across restarts & 24h idle
            ApprovalMemory m = ApprovalMemory.Load(approvalFile, now);
            Check(!m.PermanentTakeover, "permanent takeover defaults to false");
            m.PermanentTakeover = true;
            m.Remember("conv1", "c:\\windows\\system32\\notepad.exe", "full", now);
            Check(m.Save(approvalFile), "saves permanent takeover with schema 1");

            ApprovalMemory afterWeek = ApprovalMemory.Load(approvalFile, now + 7 * 86400);
            Check(afterWeek.PermanentTakeover, "permanent takeover survives 7 days without re-prompting");
            Check(afterWeek.Conversations == 0, "ephemeral conversation table still prunes independently");

            afterWeek.PermanentTakeover = false;
            Check(afterWeek.Save(approvalFile), "saves disabled permanent takeover");
            Check(!ApprovalMemory.Load(approvalFile, now + 7 * 86400 + 10).PermanentTakeover, "disabling permanent takeover persists immediately");

            // 2. CursorPath fast approach caps & exact pixel-center normalization (multi-monitor negative origin)
            Rectangle virtualDesktop = new Rectangle(-1920, 0, 3840, 1080);
            Point leftScreen = CursorPath.Normalize(new Point(-960, 540), virtualDesktop);
            Point rightScreen = CursorPath.Normalize(new Point(960, 540), virtualDesktop);
            Check(leftScreen.X > 16000 && leftScreen.X < 17000 && leftScreen.Y > 32700 && leftScreen.Y < 32850, "negative-origin monitor pixel normalizes to exact virtual desktop fraction");
            Check(rightScreen.X > 49000 && rightScreen.X < 49300, "primary monitor pixel normalizes to exact virtual desktop fraction");

            CursorPath initialApproach = new CursorPath(new Point(50, 50), new Point(1400, 800), 1.0f, true);
            initialApproach.Cap(72);
            Point landed1 = Point.Empty;
            int frames1 = initialApproach.Run(delegate(Point p) { landed1 = p; }, delegate { }, delegate { return 80.0; }, delegate(int ms) { });
            Check(initialApproach.DurationMs == 72 && landed1.X == 1400 && landed1.Y == 800 && frames1 >= 1, "fast pointer approach caps duration at 72ms and lands on exact target pixel");

            CursorPath chainedApproach = new CursorPath(new Point(1400, 800), new Point(1480, 920), 1.0f, true);
            chainedApproach.Cap(24);
            Point landed2 = Point.Empty;
            chainedApproach.Run(delegate(Point p) { landed2 = p; }, delegate { }, delegate { return 30.0; }, delegate(int ms) { });
            Check(chainedApproach.DurationMs == 24 && landed2.X == 1480 && landed2.Y == 920, "chained menu pointer approach caps duration at 24ms and lands on exact target pixel");

            Console.WriteLine("TOTAL " + count);
            return 0;
        } catch (Exception ex) {
            Console.WriteLine("FAIL " + ex.Message);
            return 1;
        }
    }
}
