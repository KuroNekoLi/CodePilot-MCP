using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class CodePilotWindowsDesktop {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x,y; public POINT(int X,int Y){x=X;y=Y;} }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
    public sealed class Position { public int x {get;set;} public int y {get;set;} }
    public sealed class Size { public int w {get;set;} public int h {get;set;} }
    public sealed class Window {
        public long id {get;set;} public int pid {get;set;}
        public string app {get;set;} public string title {get;set;} public string started {get;set;}
        public bool minimized {get;set;} public Position position {get;set;} public Size size {get;set;}
    }
    public sealed class Element {
        public string role {get;set;} public string title {get;set;} public Position position {get;set;} public Size size {get;set;}
    }
    private delegate bool EnumProc(IntPtr hwnd,IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback,IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd,out RECT rect);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd,StringBuilder text,int capacity);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd,IntPtr dc,uint flags);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT { public int dx,dy; public uint mouseData,dwFlags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT { public ushort vk,scan; public uint flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] private struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mouse;
        [FieldOffset(0)] public KEYBDINPUT key;
    }
    [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint type; public INPUTUNION data; }
    [DllImport("user32.dll",SetLastError=true)] private static extern uint SendInput(uint count,INPUT[] inputs,int size);
    private static Process owner;
    public static void AttachOwner(int pid){
        owner=Process.GetProcessById(pid);
        if(owner.SessionId!=Process.GetCurrentProcess().SessionId)throw Fail("WINDOWS_OWNER_SESSION_MISMATCH");
        var handle=owner.Handle; AssertOwner();
    }
    public static void AssertOwner(){if(owner==null||owner.HasExited)throw Fail("WINDOWS_ADAPTER_REVOKED");}
    private static Exception Fail(string code){return new InvalidOperationException(code);}
    public static void Init() {
        // Use physical pixels consistently for UIA, GetWindowRect and pointer input.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
    }
    private static Window Describe(IntPtr hwnd) {
        RECT r;
        if(!IsWindow(hwnd)||!IsWindowVisible(hwnd)||!GetWindowRect(hwnd,out r)||r.Right<=r.Left||r.Bottom<=r.Top)return null;
        var b=new StringBuilder(1024); GetWindowText(hwnd,b,b.Capacity); if(b.Length==0)return null;
        uint pid; GetWindowThreadProcessId(hwnd,out pid);
        try {
            using(var p=Process.GetProcessById((int)pid)){
                if(p.SessionId!=Process.GetCurrentProcess().SessionId)return null;
                return new Window{id=hwnd.ToInt64(),pid=(int)pid,app=p.ProcessName,title=b.ToString(),
                    started=p.StartTime.ToUniversalTime().Ticks.ToString(),minimized=IsIconic(hwnd),
                    position=new Position{x=r.Left,y=r.Top},size=new Size{w=r.Right-r.Left,h=r.Bottom-r.Top}};
            }
        } catch {return null;}
    }
    public static Window[] Windows(string app) {
        var windows=new List<Window>();
        EnumWindows(delegate(IntPtr hwnd,IntPtr unused) {
            var w=Describe(hwnd);
            if(w!=null&&(String.IsNullOrEmpty(app)||String.Equals(w.app,app,StringComparison.OrdinalIgnoreCase))) windows.Add(w);
            return true;
        },IntPtr.Zero);
        if(windows.Count>200)throw Fail("WINDOWS_WINDOW_LIMIT");
        return windows.ToArray();
    }
    public static Window Verify(long id,int pid,string app,string title,string started,bool foreground) {
        AssertOwner();
        var w=Describe(new IntPtr(id));
        if(w==null||w.minimized||w.pid!=pid||w.app!=app||w.title!=title||w.started!=started)
            throw Fail("WINDOWS_WINDOW_IDENTITY_CHANGED");
        if(foreground&&GetForegroundWindow().ToInt64()!=id)throw Fail("WINDOWS_FOREGROUND_REQUIRED");
        return w;
    }
    public static Window Focus(string app,string title) {
        AssertOwner();
        var matches=Windows(app).Where(candidate=>!candidate.minimized&&(String.IsNullOrEmpty(title)||candidate.title==title)).ToArray();
        if(matches.Length!=1)throw Fail("WINDOWS_WINDOW_AMBIGUOUS_OR_MISSING");
        var w=matches[0];
        if(GetForegroundWindow().ToInt64()!=w.id){
            SetForegroundWindow(new IntPtr(w.id)); Thread.Sleep(120);
        }
        return Verify(w.id,w.pid,w.app,w.title,w.started,true);
    }
    private static string Role(AutomationElement.AutomationElementInformation i) {
        if(i.IsPassword)return "AXSecureTextField";
        var t=i.ControlType;
        if(t==ControlType.Edit)return "AXTextField";
        if(t==ControlType.Document)return "AXTextArea";
        if(t==ControlType.Button)return "AXButton";
        if(t==ControlType.Text)return "AXStaticText";
        if(t==ControlType.CheckBox)return "AXCheckBox";
        if(t==ControlType.RadioButton)return "AXRadioButton";
        if(t==ControlType.ComboBox)return "AXComboBox";
        if(t==ControlType.Hyperlink)return "AXLink";
        if(t==ControlType.MenuItem)return "AXMenuItem";
        if(t==ControlType.ListItem)return "AXRow";
        if(t==ControlType.TabItem)return "AXTab";
        return "AXGroup";
    }
    private static void Walk(AutomationElement e,int depth,int max,List<Element> output) {
        if(output.Count>=800)throw Fail("WINDOWS_UI_ELEMENT_LIMIT");
        var i=e.Current;
        var r=i.BoundingRectangle;
        var role=Role(i);
        if(!i.IsOffscreen&&!r.IsEmpty&&r.Width>0&&r.Height>0&&r.Width<100000&&r.Height<100000&&Math.Abs(r.X)<100000&&Math.Abs(r.Y)<100000){
            // Do not read ValuePattern, TextPattern contents, or password values.
            string title=role=="AXSecureTextField"?"":(role=="AXTextField"||role=="AXTextArea"?(i.LabeledBy==null?"":i.LabeledBy.Current.Name):i.Name);
            output.Add(new Element{role=role,title=(title??"").Substring(0,Math.Min((title??"").Length,300)),
                position=new Position{x=(int)Math.Floor(r.X),y=(int)Math.Floor(r.Y)},
                size=new Size{w=(int)Math.Ceiling(r.Width),h=(int)Math.Ceiling(r.Height)}});
        }
        if(depth>=max)return;
        var walker=TreeWalker.ControlViewWalker;
        for(var c=walker.GetFirstChild(e);c!=null;c=walker.GetNextSibling(c))Walk(c,depth+1,max,output);
    }
    public static Element[] UI(string app,int depth) {
        if(String.IsNullOrEmpty(app)||depth<1||depth>8)throw Fail("WINDOWS_UI_SCOPE_REQUIRED");
        var output=new List<Element>();
        foreach(var w in Windows(app).Where(x=>!x.minimized)){
            var root=AutomationElement.FromHandle(new IntPtr(w.id));
            if(root==null)throw Fail("WINDOWS_UI_ROOT_UNAVAILABLE");
            output.Add(new Element{role="AXWindow",title=w.title,position=w.position,size=w.size});
            var walker=TreeWalker.ControlViewWalker;
            for(var c=walker.GetFirstChild(root);c!=null;c=walker.GetNextSibling(c))Walk(c,1,depth,output);
            Verify(w.id,w.pid,w.app,w.title,w.started,false);
        }
        return output.ToArray();
    }
    private static void Foreground(Window target) {Verify(target.id,target.pid,target.app,target.title,target.started,true);}
    private static void PointIn(Window target,int x,int y) {
        var w=Verify(target.id,target.pid,target.app,target.title,target.started,true);
        if(x<w.position.x||y<w.position.y||x>=w.position.x+w.size.w||y>=w.position.y+w.size.h||
            GetAncestor(WindowFromPoint(new POINT(x,y)),2).ToInt64()!=w.id)
            throw Fail("WINDOWS_POINT_OUTSIDE_VISIBLE_TARGET");
    }
    private static void Emit(INPUT[] inputs) {
        AssertOwner();
        if(SendInput((uint)inputs.Length,inputs,Marshal.SizeOf(typeof(INPUT)))!=inputs.Length)
            throw Fail("WINDOWS_INPUT_DENIED");
    }
    private static INPUT Mouse(uint flag,uint data) {
        return new INPUT{type=0,data=new INPUTUNION{mouse=new MOUSEINPUT{dwFlags=flag,mouseData=data}}};
    }
    private static INPUT Key(ushort vk,ushort scan,uint flags) {
        return new INPUT{type=1,data=new INPUTUNION{key=new KEYBDINPUT{vk=vk,scan=scan,flags=flags}}};
    }
    public static void Move(Window target,int x,int y) {
        PointIn(target,x,y);
        if(!SetCursorPos(x,y))throw Fail("WINDOWS_POINTER_DENIED");
        PointIn(target,x,y);
    }
    public static void Click(Window target,int x,int y,string button,int count) {
        if(count<1||count>2)throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        uint down=button=="left"?2u:button=="right"?8u:button=="middle"?32u:0u;
        if(down==0)throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        for(int i=0;i<count;i++){
            Move(target,x,y); Emit(new[]{Mouse(down,0),Mouse(down*2,0)});
            if(i+1<count)Thread.Sleep(80);
        }
    }
    public static void Scroll(Window target,int x,int y,string direction,int amount) {
        if(amount<1||amount>30)throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        Move(target,x,y);
        bool horizontal=direction=="left"||direction=="right";
        if(!horizontal&&direction!="up"&&direction!="down")throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        int delta=120*amount*((direction=="down"||direction=="left")?-1:1);
        Emit(new[]{Mouse(horizontal?0x1000u:0x800u,unchecked((uint)delta))});
    }
    public static void Drag(Window target,int x,int y,int endX,int endY,int duration) {
        if(duration<100||duration>3000)throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        int steps=Math.Max(5,Math.Min(40,duration/30));
        for(int i=0;i<=steps;i++)PointIn(target,x+(endX-x)*i/steps,y+(endY-y)*i/steps);
        Move(target,x,y); Emit(new[]{Mouse(2,0)});
        try {for(int i=1;i<=steps;i++){Move(target,x+(endX-x)*i/steps,y+(endY-y)*i/steps);Thread.Sleep(duration/steps);}}
        finally {var release=new[]{Mouse(4,0)};SendInput(1,release,Marshal.SizeOf(typeof(INPUT)));}
    }
    private static readonly Dictionary<string,ushort> Keys=new Dictionary<string,ushort>(StringComparer.OrdinalIgnoreCase){
        {"tab",9},{"return",13},{"enter",13},{"escape",27},{"esc",27},{"backspace",8},{"delete",46},{"space",32},
        {"home",36},{"end",35},{"pageup",33},{"pagedown",34},{"left",37},{"leftarrow",37},{"up",38},{"uparrow",38},
        {"right",39},{"rightarrow",39},{"down",40},{"downarrow",40}
    };
    public static void Press(Window target,string combo) {
        Foreground(target);
        var parts=combo.ToLowerInvariant().Split('+'); var mods=new List<ushort>();
        if(parts.Length>3)throw Fail("WINDOWS_KEY_NOT_SUPPORTED");
        for(int i=0;i<parts.Length-1;i++){
            ushort m=parts[i]=="ctrl"||parts[i]=="control"||parts[i]=="cmd"||parts[i]=="command"?(ushort)17:parts[i]=="shift"?(ushort)16:(ushort)0;
            if(m==0||mods.Contains(m))throw Fail("WINDOWS_KEY_NOT_SUPPORTED"); mods.Add(m);
        }
        string last=parts[parts.Length-1]; ushort vk;
        if(!Keys.TryGetValue(last,out vk)){
            if(last.Length==1&&((last[0]>='a'&&last[0]<='z')||(last[0]>='0'&&last[0]<='9')))vk=(ushort)Char.ToUpperInvariant(last[0]);
            else throw Fail("WINDOWS_KEY_NOT_SUPPORTED");
        }
        // Do not emit OS/session-switching shortcuts.
        if(mods.Count>0&&(vk==27||vk==9&&mods.Contains(17)))throw Fail("WINDOWS_KEY_NOT_SUPPORTED");
        var inputs=new List<INPUT>();
        foreach(var m in mods)inputs.Add(Key(m,0,0));
        uint extended=(vk>=33&&vk<=40||vk==46)?1u:0u;
        inputs.Add(Key(vk,0,extended)); inputs.Add(Key(vk,0,extended|2));
        for(int i=mods.Count-1;i>=0;i--)inputs.Add(Key(mods[i],0,2));
        Foreground(target); Emit(inputs.ToArray());
    }
    private static void FocusedEdit(Window target,int x,int y) {
        Foreground(target);
        var focused=AutomationElement.FocusedElement;
        if(focused==null||focused.Current.IsPassword)throw Fail("WINDOWS_FOCUSED_INPUT_UNVERIFIED");
        var bounds=focused.Current.BoundingRectangle;
        if(bounds.IsEmpty||!bounds.Contains(new System.Windows.Point(x,y)))throw Fail("WINDOWS_FOCUSED_INPUT_UNVERIFIED");
        PointIn(target,x,y);
        var t=focused.Current.ControlType;
        if(t!=ControlType.Edit&&t!=ControlType.Document)throw Fail("WINDOWS_FOCUSED_INPUT_UNVERIFIED");
        var walker=TreeWalker.RawViewWalker;
        bool owned=false;
        for(var e=focused;e!=null;e=walker.GetParent(e)){
            int handle=e.Current.NativeWindowHandle;
            if(handle!=0&&GetAncestor(new IntPtr(handle),2).ToInt64()==target.id){owned=true;break;}
        }
        if(!owned)throw Fail("WINDOWS_FOCUSED_INPUT_UNVERIFIED");
    }
    public static void Type(Window target,string text,int x,int y) {
        if(String.IsNullOrEmpty(text)||text.Length>5000||text.Any(c=>Char.IsControl(c)))throw Fail("WINDOWS_INPUT_ARGUMENT_INVALID");
        FocusedEdit(target,x,y);
        for(int i=0;i<text.Length;i++){
            if(i%16==0)FocusedEdit(target,x,y); else Foreground(target);
            ushort c=text[i]; Emit(new[]{Key(0,c,4),Key(0,c,6)});
        }
    }
    public static POINT Cursor(){POINT p;if(!GetCursorPos(out p))throw Fail("WINDOWS_POINTER_UNAVAILABLE");return p;}
    public static string Screenshot(long id,string title,int x,int y,int width,int height,int maxDimension) {
        AssertOwner();
        var w=Describe(new IntPtr(id));
        if(w==null||w.title!=title||w.minimized||w.position.x!=x||w.position.y!=y||w.size.w!=width||w.size.h!=height)
            throw Fail("WINDOWS_SCREENSHOT_TARGET_CHANGED");
        if(width<1||height<1||(long)width*height>32000000||maxDimension<256||maxDimension>1280)
            throw Fail("WINDOWS_SCREENSHOT_LIMIT");
        var root=AutomationElement.FromHandle(new IntPtr(id));
        if(root==null||root.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.IsPasswordProperty,true))!=null)throw Fail("WINDOWS_SENSITIVE_WINDOW_DENIED");
        using(var bmp=new Bitmap(width,height,PixelFormat.Format32bppRgb)){
            using(var graphics=Graphics.FromImage(bmp)){
                var dc=graphics.GetHdc(); bool ok;
                try{ok=PrintWindow(new IntPtr(id),dc,2);}finally{graphics.ReleaseHdc(dc);}
                if(!ok)throw Fail("WINDOWS_SCREENSHOT_UNAVAILABLE");
            }
            var current=Verify(w.id,w.pid,w.app,w.title,w.started,false);
            if(current.position.x!=x||current.position.y!=y||current.size.w!=width||current.size.h!=height)
                throw Fail("WINDOWS_SCREENSHOT_TARGET_CHANGED");
            double scale=Math.Min(1.0,(double)maxDimension/Math.Max(width,height));
            using(var output=new Bitmap(bmp,Math.Max(1,(int)Math.Round(width*scale)),Math.Max(1,(int)Math.Round(height*scale))))
            using(var stream=new MemoryStream()){output.Save(stream,ImageFormat.Jpeg);return Convert.ToBase64String(stream.ToArray());}
        }
    }
}

public static class CodePilotWindowsDesktopProgram {
    private static object Value(Dictionary<string,object> a,string key){object v;return a.TryGetValue(key,out v)?v:null;}
    private static string Str(Dictionary<string,object> a,string key){return Convert.ToString(Value(a,key),System.Globalization.CultureInfo.InvariantCulture)??"";}
    private static int Int(Dictionary<string,object> a,string key){return Convert.ToInt32(Value(a,key),System.Globalization.CultureInfo.InvariantCulture);}
    private static long Long(Dictionary<string,object> a,string key){return Convert.ToInt64(Value(a,key),System.Globalization.CultureInfo.InvariantCulture);}
    private static Dictionary<string,object> Obj(Dictionary<string,object> a,string key){var d=Value(a,key) as Dictionary<string,object>;if(d==null)throw new InvalidOperationException("WINDOWS_INPUT_ARGUMENT_INVALID");return d;}
    private static CodePilotWindowsDesktop.Window Target(Dictionary<string,object> a){
        var t=Obj(a,"target");
        return CodePilotWindowsDesktop.Verify(Long(t,"id"),Int(t,"pid"),Str(t,"app"),Str(t,"title"),Str(t,"started"),true);
    }
    [MTAThread] public static int Main(){
        Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
        var serializer=new System.Web.Script.Serialization.JavaScriptSerializer{MaxJsonLength=8*1024*1024,RecursionLimit=20};
        object result;
        try {
            if(!Environment.UserInteractive||Process.GetCurrentProcess().SessionId==0)throw new InvalidOperationException("WINDOWS_INTERACTIVE_DESKTOP_REQUIRED");
            CodePilotWindowsDesktop.Init();
            string raw=Console.In.ReadToEnd();
            if(raw.Length>100000)throw new InvalidOperationException("WINDOWS_INPUT_ARGUMENT_INVALID");
            var request=serializer.Deserialize<Dictionary<string,object>>(raw);var a=Obj(request,"args");
            CodePilotWindowsDesktop.AttachOwner(Int(request,"parent_pid"));
            switch(Str(request,"tool")){
                case "check_permissions":
                    result=new{interactive=true,session_id=Process.GetCurrentProcess().SessionId,ui_automation=AutomationElement.RootElement!=null};break;
                case "list_windows": result=new{windows=CodePilotWindowsDesktop.Windows(Str(a,"app"))};break;
                case "get_ui_elements":
                    var items=CodePilotWindowsDesktop.UI(Str(a,"app"),Int(a,"max_depth"));result=new{elements=items,count=items.Length};break;
                case "get_screen_info":
                    result=new{screens=System.Windows.Forms.Screen.AllScreens.Select(s=>new{x=s.Bounds.X,y=s.Bounds.Y,width=s.Bounds.Width,height=s.Bounds.Height,primary=s.Primary}).ToArray()};break;
                case "get_cursor_position":
                    var pos=CodePilotWindowsDesktop.Cursor();result=new{x=pos.x,y=pos.y};break;
                case "focus_window":result=new{target=CodePilotWindowsDesktop.Focus(Str(a,"app"),Str(a,"title"))};break;
                case "click":CodePilotWindowsDesktop.Click(Target(a),Int(a,"x"),Int(a,"y"),Str(a,"button"),Int(a,"click_count"));result=new{ok=true};break;
                case "move_mouse":CodePilotWindowsDesktop.Move(Target(a),Int(a,"x"),Int(a,"y"));result=new{ok=true};break;
                case "scroll":CodePilotWindowsDesktop.Scroll(Target(a),Int(a,"x"),Int(a,"y"),Str(a,"direction"),Int(a,"amount"));result=new{ok=true};break;
                case "drag":CodePilotWindowsDesktop.Drag(Target(a),Int(a,"start_x"),Int(a,"start_y"),Int(a,"end_x"),Int(a,"end_y"),Int(a,"duration_ms"));result=new{ok=true};break;
                case "press_key":CodePilotWindowsDesktop.Press(Target(a),Str(a,"key"));result=new{ok=true};break;
                case "type_text":CodePilotWindowsDesktop.Type(Target(a),Str(a,"text"),Int(a,"expected_x"),Int(a,"expected_y"));result=new{ok=true};break;
                case "screenshot":
                    if(Str(a,"mode")!="window"||Str(a,"format")!="jpeg"||Convert.ToBoolean(Value(a,"ruler")))throw new InvalidOperationException("WINDOWS_SCREENSHOT_MODE_UNSUPPORTED");
                    result=new{jpeg=CodePilotWindowsDesktop.Screenshot(Long(a,"window_id"),Str(a,"window_title"),Int(a,"expected_x"),Int(a,"expected_y"),Int(a,"expected_width"),Int(a,"expected_height"),Int(a,"max_dimension"))};break;
                case "open_application":
                    string exe;
                    switch(Str(a,"name").ToLowerInvariant()){
                        case "notepad":exe="notepad.exe";break;
                        case "calculator":case "calc":exe="calc.exe";break;
                        case "paint":case "mspaint":exe="mspaint.exe";break;
                        default:throw new InvalidOperationException("WINDOWS_APPLICATION_NOT_ALLOWED");
                    }
                    CodePilotWindowsDesktop.AssertOwner();
                    Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,exe)){UseShellExecute=false});result=new{ok=true};break;
                default:throw new InvalidOperationException("WINDOWS_TOOL_UNSUPPORTED");
            }
        } catch(Exception e) {
            string code="WINDOWS_DESKTOP_NATIVE_FAILED";
            for(var cur=e;cur!=null;cur=cur.InnerException)if(System.Text.RegularExpressions.Regex.IsMatch(cur.Message,@"^WINDOWS_[A-Z_]+$")){code=cur.Message;break;}
            result=new{error=code};
        }
        Console.WriteLine(serializer.Serialize(result));return 0;
    }
}
