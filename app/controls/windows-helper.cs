using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows;
using System.Windows.Automation;

public sealed class ControlInfo {
  public string id, role, name;
  public double x, y, width, height;
  public bool? state;
  public int? childCount;

  public bool Same(ControlInfo other) {
    return other != null && id == other.id && role == other.role && name == other.name &&
      Math.Abs(x - other.x) <= 1.5 && Math.Abs(y - other.y) <= 1.5 &&
      Math.Abs(width - other.width) <= 1.5 && Math.Abs(height - other.height) <= 1.5 &&
      state == other.state;
  }
}

[ComImport, Guid("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IUIAutomationCom {
  void CompareElements();
  void CompareRuntimeIds();
  void GetRootElement();
  void ElementFromHandle();
  void ElementFromPoint();
  [PreserveSig] int GetFocusedElement(out IUIAutomationElementCom element);
}

[ComImport, Guid("D22108AA-8AC5-49A5-837B-37BBB3D7591E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IUIAutomationElementCom {
  void SetFocus();
  void GetRuntimeId();
  void FindFirst();
  void FindAll();
  void FindFirstBuildCache();
  void FindAllBuildCache();
  void BuildUpdatedCache();
  void GetCurrentPropertyValue();
  void GetCurrentPropertyValueEx();
  void GetCachedPropertyValue();
  void GetCachedPropertyValueEx();
  [PreserveSig] int GetCurrentPatternAs(int patternId, ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object pattern);
  void GetCachedPatternAs();
  [PreserveSig] int GetCurrentPattern(int patternId, [MarshalAs(UnmanagedType.IUnknown)] out object pattern);
}

[ComImport, Guid("17E21576-996C-4870-99D9-BFF323380C06"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IUIAutomationTextEditPatternCom {
  void RangeFromPoint();
  void RangeFromChild();
  void GetSelection();
  void GetVisibleRanges();
  void get_DocumentRange();
  void get_SupportedTextSelection();
  [PreserveSig] int GetActiveComposition([MarshalAs(UnmanagedType.IUnknown)] out object range);
  [PreserveSig] int GetConversionTarget([MarshalAs(UnmanagedType.IUnknown)] out object range);
}

public static class ImeProbe {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
  static readonly Guid ClsidUia8 = new Guid("E22AD333-B25F-460C-83D0-0581107395C9");
  static readonly Guid IidTextEdit = new Guid("17E21576-996C-4870-99D9-BFF323380C06");

  public static bool IsComposing(int self) {
    object uiaObj = null;
    IUIAutomationElementCom focused = null;
    object patObj = null;
    object rangeObj = null;
    try {
      IntPtr hwnd = GetForegroundWindow();
      int owner = 0;
      if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out owner) == 0 || owner <= 0 || owner == self)
        return false;
      var t = Type.GetTypeFromCLSID(ClsidUia8);
      if (t == null) return false;
      uiaObj = Activator.CreateInstance(t);
      var uia = (IUIAutomationCom)uiaObj;
      if (uia.GetFocusedElement(out focused) != 0 || focused == null) return false;
      Guid iid = IidTextEdit;
      if (focused.GetCurrentPatternAs(10032, ref iid, out patObj) != 0 || patObj == null) return false;
      var pat = (IUIAutomationTextEditPatternCom)patObj;
      return pat.GetActiveComposition(out rangeObj) == 0 && rangeObj != null;
    } catch {
      return false;
    } finally {
      if (rangeObj != null) Marshal.ReleaseComObject(rangeObj);
      if (patObj != null) Marshal.ReleaseComObject(patObj);
      if (focused != null) Marshal.ReleaseComObject(focused);
      if (uiaObj != null) Marshal.ReleaseComObject(uiaObj);
    }
  }
}

public sealed class Place {
  public string id;
  public double x, y, width, height;

  static bool Valid(double value) {
    return !Double.IsNaN(value) && !Double.IsInfinity(value) && Math.Abs(value) <= 1000000;
  }

  public static Place From(Rect box) {
    return box.IsEmpty || !Valid(box.X) || !Valid(box.Y) ||
      !Valid(box.Width) || !Valid(box.Height) || box.Width < 1 || box.Height < 1 ? null :
      new Place { x = box.X, y = box.Y, width = box.Width, height = box.Height };
  }
}

public sealed class FocusInfo {
  public string window;
  public Place frame, field, outer, visible;
}

public sealed class ActiveWindow {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out WindowRect rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(
    IntPtr window, int attribute, out WindowRect rect, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(
    IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr min, IntPtr max);
  const int MAX_READBACK_CHARS = 65536;

  static string ReadBoundedName(AutomationElement element) {
    string raw = element.Current.Name;
    if (String.IsNullOrEmpty(raw)) return raw;
    return raw.Length > MAX_READBACK_CHARS ? raw.Substring(0, MAX_READBACK_CHARS) : raw;
  }

  public static bool TrimMemory() {
    retainedElements.Clear();
    try {
      System.Runtime.GCSettings.LargeObjectHeapCompactionMode =
        System.Runtime.GCLargeObjectHeapCompactionMode.CompactOnce;
    } catch {}
    GC.Collect(2, GCCollectionMode.Forced, true, true);
    GC.WaitForPendingFinalizers();
    GC.Collect(2, GCCollectionMode.Forced, true, true);
    try {
      SetProcessWorkingSetSize(GetCurrentProcess(), new IntPtr(-1), new IntPtr(-1));
    } catch {}
    return true;
  }
  struct WindowRect {
    public int left, top, right, bottom;
    public Place Box() {
      return new Place { x = left, y = top, width = right - left, height = bottom - top };
    }
  }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
  struct Pixel { public int x, y; }

  public string window;
  public List<ControlInfo> controls = new List<ControlInfo>();
  public bool truncated;
  public bool pointerOnly;
  public bool backgroundTab;
  readonly IntPtr handle;
  readonly int owner, self;
  readonly AutomationElement root;
  static readonly CacheRequest SharedCache = BuildCacheRequest();
  readonly CacheRequest cache = SharedCache;
  readonly TreeWalker walker = TreeWalker.ControlViewWalker;
  static SHA256 sharedSha;
  static readonly char[] HexChars = "0123456789abcdef".ToCharArray();

  static string ToHexLower(byte[] bytes) {
    var chars = new char[bytes.Length * 2];
    for (int i = 0; i < bytes.Length; i++) {
      int b = bytes[i];
      chars[i * 2] = HexChars[b >> 4];
      chars[i * 2 + 1] = HexChars[b & 0x0f];
    }
    return new string(chars);
  }

  static CacheRequest BuildCacheRequest() {
    var req = new CacheRequest();
    req.Add(AutomationElement.RuntimeIdProperty);
    req.Add(AutomationElement.ControlTypeProperty);
    req.Add(AutomationElement.ClassNameProperty);
    req.Add(AutomationElement.ProcessIdProperty);
    req.Add(AutomationElement.IsPasswordProperty);
    req.Add(AutomationElement.IsOffscreenProperty);
    req.Add(AutomationElement.IsEnabledProperty);
    req.Add(AutomationElement.BoundingRectangleProperty);
    req.Add(AutomationElement.IsTogglePatternAvailableProperty);
    req.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
    req.Add(AutomationElement.IsInvokePatternAvailableProperty);
    req.Add(AutomationElement.IsValuePatternAvailableProperty);
    req.Add(AutomationElement.NativeWindowHandleProperty);
    req.Add(TogglePattern.ToggleStateProperty);
    req.Add(SelectionItemPattern.IsSelectedProperty);
    req.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
    req.Add(ValuePattern.IsReadOnlyProperty);
    return req;
  }
  readonly Stopwatch timer = Stopwatch.StartNew();
  int remaining = 320;
  AutomationElement target;
  object targetPattern;

  static IntPtr cachedHandle;
  static int cachedOwner;
  static int cachedSelf;
  static string cachedWindow;
  static AutomationElement cachedRoot;
  static string retainedWindow;
  static readonly Dictionary<string, AutomationElement> retainedElements =
    new Dictionary<string, AutomationElement>(128);

  static void ClearCache() {
    cachedHandle = IntPtr.Zero;
    cachedOwner = 0;
    cachedSelf = 0;
    cachedWindow = null;
    cachedRoot = null;
    retainedWindow = null;
    retainedElements.Clear();
  }

  // PROCESS_QUERY_LIMITED_INFORMATION works for elevated and AppContainer
  // processes where PROCESS_QUERY_INFORMATION fails with access denied.
  public static long ProcessStartTime(int pid) {
    if (pid <= 0) throw new InvalidOperationException();
    var process = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
    if (process == IntPtr.Zero) throw new InvalidOperationException();
    try {
      long created, exit, kernel, user;
      if (!GetProcessTimes(process, out created, out exit, out kernel, out user))
        throw new InvalidOperationException();
      return created;
    } finally {
      CloseHandle(process);
    }
  }

  static string Identity(AutomationElement element, string prefix) {
    int[] id = null;
    try {
      id = element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true) as int[];
    } catch {}
    if (id == null || id.Length == 0) id = element.GetRuntimeId();
    if (id == null || id.Length == 0) throw new InvalidOperationException();
    var sha = sharedSha ?? (sharedSha = SHA256.Create());
    var bytes = Encoding.UTF8.GetBytes(prefix + ":" + String.Join(".", id));
    return ToHexLower(sha.ComputeHash(bytes));
  }

  public ActiveWindow(int self) : this(self, null) {}
  public ActiveWindow(int self, string expectedWindow) {
    this.self = self;
    // PER_MONITOR_AWARE_V2 keeps the native hit test in UIA physical pixels.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException();
    if (self <= 0) throw new InvalidOperationException();
    if (!String.IsNullOrEmpty(expectedWindow)) {
      IntPtr found = IntPtr.Zero;
      int foundOwner = 0;
      AutomationElement foundRoot = null;
      string foundToken = null;
      IntPtr fg = GetForegroundWindow();
      if (fg != IntPtr.Zero && MatchWindowToken(fg, self, expectedWindow, out foundOwner, out foundRoot, out foundToken)) {
        found = fg;
      } else if (cachedHandle != IntPtr.Zero && MatchWindowToken(cachedHandle, self, expectedWindow, out foundOwner, out foundRoot, out foundToken)) {
        found = cachedHandle;
      } else {
        EnumWindows(delegate(IntPtr h, IntPtr _) {
          if (MatchWindowToken(h, self, expectedWindow, out foundOwner, out foundRoot, out foundToken)) {
            found = h;
            return false;
          }
          return true;
        }, IntPtr.Zero);
      }
      if (found == IntPtr.Zero || foundRoot == null) throw new InvalidOperationException();
      handle = found;
      owner = foundOwner;
      root = foundRoot;
      window = foundToken;
      backgroundTab = GetForegroundWindow() != found;
    } else {
      handle = GetForegroundWindow();
      GetWindowThreadProcessId(handle, out owner);
      if (owner == self || owner <= 0 || !Active()) throw new InvalidOperationException();
      if (handle == cachedHandle && owner == cachedOwner && self == cachedSelf &&
          cachedRoot != null && cachedWindow != null) {
        root = cachedRoot;
        window = cachedWindow;
      } else {
        root = AutomationElement.FromHandle(handle);
        if (root.Current.ProcessId == self || root.Current.IsPassword || root.Current.IsOffscreen)
          throw new InvalidOperationException();
        window = Identity(root, owner + ":" + ProcessStartTime(owner) + ":" + handle);
        cachedHandle = handle;
        cachedOwner = owner;
        cachedSelf = self;
        cachedWindow = window;
        cachedRoot = root;
      }
    }
  }

  static bool MatchWindowToken(
    IntPtr candidate,
    int self,
    string expectedToken,
    out int pid,
    out AutomationElement element,
    out string token
  ) {
    pid = 0;
    element = null;
    token = null;
    try {
      if (candidate == IntPtr.Zero || !IsWindow(candidate) || !IsWindowVisible(candidate) ||
          !IsWindowEnabled(candidate) || IsIconic(candidate))
        return false;
      int ownerPid;
      if (GetWindowThreadProcessId(candidate, out ownerPid) == 0 || ownerPid <= 0 || ownerPid == self)
        return false;
      var rootEl = AutomationElement.FromHandle(candidate);
      if (rootEl == null || rootEl.Current.ProcessId == self || rootEl.Current.IsPassword || rootEl.Current.IsOffscreen)
        return false;
      string computed = Identity(rootEl, ownerPid + ":" + ProcessStartTime(ownerPid) + ":" + candidate);
      if (!String.Equals(computed, expectedToken, StringComparison.Ordinal)) return false;
      pid = ownerPid;
      element = rootEl;
      token = computed;
      return true;
    } catch {
      return false;
    }
  }

  public bool Alive() {
    int pid;
    return handle != IntPtr.Zero && IsWindow(handle) &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
  }

  // Pre-load Windows UI Automation assembly metadata on warm-up without touching app windows.
  public static void Load() {
    var desktop = AutomationElement.RootElement;
    if (desktop != null) {
      Place.From(desktop.Current.BoundingRectangle);
    }
  }

  public bool Active() {
    int pid;
    return handle != IntPtr.Zero && GetForegroundWindow() == handle &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
  }

  public static bool VisibleBounds(IntPtr window, out Place outer, out Place visible) {
    WindowRect raw, extended;
    if (GetWindowRect(window, out raw) &&
        DwmGetWindowAttribute(window, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
          out extended, Marshal.SizeOf(typeof(WindowRect))) == 0) {
      outer = raw.Box();
      visible = extended.Box();
      return true;
    }
    outer = null;
    visible = null;
    return false;
  }

  // Which control gets the keys. Only an opaque ID and a place. Its name, kind
  // and text are never asked for.
  public static FocusInfo Focus(int self) {
    var view = new ActiveWindow(self);
    var info = new FocusInfo {
      window = view.window, frame = Place.From(view.root.Current.BoundingRectangle)
    };
    try {
      var element = AutomationElement.FocusedElement;
      if (element != null && element.Current.ProcessId != self && element.Current.HasKeyboardFocus &&
          !Automation.Compare(element, view.root)) {
        var field = Place.From(element.Current.BoundingRectangle);
        if (field != null) {
          field.id = Identity(element, view.window);
          info.field = field;
        }
      }
    } catch (Exception) {
      info.field = null;
    }
    // GetWindowRect includes invisible DWM resize borders on normal, snapped,
    // and maximized windows. DWM reports the visible frame in physical pixels.
    Place outer, visible;
    if (VisibleBounds(view.handle, out outer, out visible)) {
      info.outer = outer;
      info.visible = visible;
    }
    return view.Active() ? info : null;
  }

  bool Allowed(AutomationElement element) {
    var info = element.Cached;
    var type = info.ControlType;
    return info.ProcessId > 0 && info.ProcessId != self && info.IsEnabled && !info.IsPassword && !info.IsOffscreen &&
      type != ControlType.Spinner &&
      (type != ControlType.Window || Inner(info.NativeWindowHandle));
  }

  // Settings, Calculator and other Store apps draw everything in a window inside
  // of the one in front. A dialog has its own, and is only read once it's in front.
  bool Inner(int native) {
    return native == 0 || GetAncestor(new IntPtr(native), 2 /* GA_ROOT */) == handle;
  }

  // UWP/WinUI apps (Calculator, Settings, etc.) host interactive controls inside
  // a Windows.UI.Core.CoreWindow child under ApplicationFrameWindow. Traverse
  // through it without exposing the host window itself as a clickable control.
  bool CoreHost(AutomationElement element) {
    var info = element.Cached;
    return info.ProcessId > 0 && info.ProcessId != self && info.IsEnabled &&
      !info.IsPassword && !info.IsOffscreen &&
      info.ControlType == ControlType.Window &&
      String.Equals(info.ClassName, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal);
  }

  static string Role(ControlType type) {
    if (type == ControlType.Button) return "button";
    if (type == ControlType.Hyperlink) return "link";
    if (type == ControlType.CheckBox) return "checkbox";
    if (type == ControlType.TabItem) return "tab";
    if (type == ControlType.RadioButton) return "radio";
    if (type == ControlType.MenuItem) return "menuitem";
    if (type == ControlType.Edit) return "field";
    if (type == ControlType.ComboBox) return "combobox";
    if (type == ControlType.ListItem || type == ControlType.TreeItem) return "listitem";
    return null;
  }

  AutomationElement Hit(int x, int y) { return Hit(x, y, null); }
  AutomationElement Hit(int x, int y, AutomationElement expected) {
    var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
    if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return null;
    AutomationElement element;
    using (cache.Activate()) {
      element = AutomationElement.FromPoint(new Point(x, y));
    }
    // A button's caption or icon can be the deepest element at its center. In a
    // list it can be a group of them, or a detail such as the date of a file.
    for (int i = 0; i < 4 && element != null; i++) {
      if (expected != null && Automation.Compare(element, expected)) return element;
      var type = element.Cached.ControlType;
      if (type != ControlType.Text && type != ControlType.Image &&
          type != ControlType.Group && type != ControlType.Edit) return element;
      element = walker.GetParent(element, cache);
    }
    return null;
  }

  // Ignore UIA defaults. A missing pattern must never look like "off".
  static bool? State(AutomationElement element, string role) {
    if (role == "checkbox" || role == "switch") {
      object value = AutomationElement.NotSupported;
      try { value = element.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true); } catch {}
      if (value == AutomationElement.NotSupported)
        value = element.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (value is ToggleState) {
        if ((ToggleState)value == ToggleState.On) return true;
        if ((ToggleState)value == ToggleState.Off) return false;
      }
    } else if (role == "radio" || role == "tab") {
      object value = AutomationElement.NotSupported;
      try { value = element.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true); } catch {}
      if (value == AutomationElement.NotSupported)
        value = element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
      return value as bool?;
    } else if (role == "menuitem") {
      object value = AutomationElement.NotSupported;
      try { value = element.GetCachedPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true); } catch {}
      if (value == AutomationElement.NotSupported)
        value = element.GetCurrentPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
      if (value is ExpandCollapseState) {
        if ((ExpandCollapseState)value == ExpandCollapseState.Expanded) return true;
        if ((ExpandCollapseState)value == ExpandCollapseState.Collapsed) return false;
      }
    }
    return null;
  }

  ControlInfo Read(AutomationElement element) { return Read(element, false); }
  ControlInfo Read(AutomationElement element, bool skipHit) {
    var info = element.Cached;
    string role = Role(info.ControlType);
    var place = Place.From(info.BoundingRectangle);
    if (role == null || place == null) return null;
    // A bullet point on a web page is a list item too, but there's nothing to choose.
    if (role == "listitem" &&
        !Object.Equals(element.GetCachedPropertyValue(AutomationElement.IsSelectionItemPatternAvailableProperty), true) &&
        !Object.Equals(element.GetCachedPropertyValue(AutomationElement.IsInvokePatternAvailableProperty), true))
      return null;
    if (!skipHit) {
      int x = (int)Math.Floor(place.x + place.width / 2);
      int y = (int)Math.Floor(place.y + place.height / 2);
      var hit = Hit(x, y, element);
      if (hit == null || !Automation.Compare(element, hit)) return null;
    }
    if (role == "button" &&
        Object.Equals(element.GetCachedPropertyValue(AutomationElement.IsTogglePatternAvailableProperty), true))
      role = "switch";
    // Never cache Name across the tree or inspect text/value patterns.
    string name = ReadBoundedName(element);
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    var result = new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      state = State(element, role),
      x = place.x, y = place.y, width = place.width, height = place.height
    };
    if (retainedWindow == window && retainedElements.Count < 512)
      retainedElements[result.id] = element;
    return result;
  }

  static string ContainerRole(ControlType type) {
    if (type == ControlType.Pane) return "panel";
    if (type == ControlType.ToolBar) return "toolbar";
    if (type == ControlType.Group) return "group";
    if (type == ControlType.Tab) return "tabbar";
    if (type == ControlType.MenuBar || type == ControlType.Menu) return "menu";
    if (type == ControlType.Document || type == ControlType.Tree || type == ControlType.List) return "document";
    return null;
  }

  bool Done(bool named, int limitCount = 96) {
    // A local name lookup must finish the walk to establish uniqueness.
    // Keep the ordinary model map small even on a busy desktop.
    if (remaining <= 0 || timer.ElapsedMilliseconds >= (named ? 3000 : 300) ||
        (!named && controls.Count >= limitCount))
      truncated = true;
    return truncated;
  }

  ControlInfo ReadContainer(AutomationElement element) {
    var info = element.Cached;
    string role = ContainerRole(info.ControlType);
    var place = Place.From(info.BoundingRectangle);
    if (role == null || place == null || place.width < 8 || place.height < 8) return null;
    string name = ReadBoundedName(element);
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    int count = 0;
    try {
      var child = walker.GetFirstChild(element, cache);
      while (child != null && count < 64) {
        try {
          if (Allowed(child) || CoreHost(child)) count++;
        } catch (Exception) {}
        try {
          child = walker.GetNextSibling(child, cache);
        } catch (Exception) {
          break;
        }
      }
    } catch {}
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      childCount = count,
      x = place.x, y = place.y, width = place.width, height = place.height
    };
  }

  AutomationElement FindById(AutomationElement parent, string rootId, ref int budget, Stopwatch sw) {
    if (parent == null || budget <= 0 || sw.ElapsedMilliseconds >= 400) return null;
    AutomationElement node;
    try {
      node = walker.GetFirstChild(parent, cache);
    } catch (Exception) {
      return null;
    }
    while (node != null && budget > 0 && sw.ElapsedMilliseconds < 400) {
      budget--;
      try {
        if (Allowed(node)) {
          try {
            if (Identity(node, node.Cached.ProcessId.ToString()) == rootId) return node;
          } catch {}
          var nested = FindById(node, rootId, ref budget, sw);
          if (nested != null) return nested;
        } else if (CoreHost(node)) {
          var nested = FindById(node, rootId, ref budget, sw);
          if (nested != null) return nested;
        }
      } catch (Exception) {}
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (Exception) {
        break;
      }
    }
    return null;
  }

  public void Walk() { Walk(false, "", ""); }
  public void Walk(bool named) { Walk(named, "", ""); }
  public void Walk(bool named, string mode, string rootId) {
    if (String.IsNullOrEmpty(rootId)) {
      retainedWindow = window;
      retainedElements.Clear();
    } else if (retainedWindow != window) {
      retainedWindow = window;
      retainedElements.Clear();
    }
    bool skeleton = String.Equals(mode, "skeleton", StringComparison.OrdinalIgnoreCase);
    AutomationElement start = root;
    if (!String.IsNullOrEmpty(rootId)) {
      int budget = 600;
      var sw = Stopwatch.StartNew();
      start = FindById(root, rootId, ref budget, sw);
      if (start == null) return;
    }
    if (skeleton) {
      VisitSkeleton(start, 0);
      return;
    }
    Visit(start, 0, named);
  }

  void VisitSkeleton(AutomationElement parent, int depth) {
    if (Done(false, 64) || depth >= 8) return;
    AutomationElement node;
    try {
      node = walker.GetFirstChild(parent, cache);
    } catch (Exception) {
      return;
    }
    if (depth >= 8 && node != null) { truncated = true; return; }
    while (node != null && !Done(false, 64)) {
      remaining--;
      try {
        if (Allowed(node)) {
          var row = ReadContainer(node) ?? Read(node);
          if (row != null) controls.Add(row);
          VisitSkeleton(node, depth + 1);
        } else if (CoreHost(node)) {
          VisitSkeleton(node, depth + 1);
        }
      } catch (Exception) {}
      if (Done(false, 64)) return;
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (Exception) {
        break;
      }
    }
  }

  void Visit(AutomationElement parent, int depth, bool named) {
    if (Done(named) || (!named && depth >= 32)) return;
    AutomationElement node;
    try {
      node = walker.GetFirstChild(parent, cache);
    } catch (Exception) {
      if (named) truncated = true;
      return;
    }
    if (depth >= 32 && node != null) { truncated = true; return; }
    while (node != null && !Done(named)) {
      remaining--;
      try {
        if (Allowed(node)) {
          var row = Read(node);
          if (row != null) controls.Add(row);
          Visit(node, depth + 1, named);
        } else if (CoreHost(node)) {
          Visit(node, depth + 1, named);
        }
      } catch (Exception) {
        if (named) truncated = true;
      }
      if (Done(named)) return;
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (Exception) {
        if (named) truncated = true;
        break;
      }
    }
  }

  static bool TryGetActivatePattern(
    AutomationElement node,
    string role,
    bool headless,
    out object pattern
  ) {
    pattern = null;
    if (!headless) {
      return role == "button" && node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern);
    }
    if (role == "button" || role == "link")
      return node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern);
    if (role == "checkbox" || role == "switch")
      return node.TryGetCurrentPattern(TogglePattern.Pattern, out pattern);
    if (role == "tab" || role == "radio")
      return node.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern);
    if (role == "menuitem")
      return node.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern) ||
        node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern);
    return false;
  }

  public void Probe(int x, int y) { Probe(x, y, false); }
  public void Probe(int x, int y, bool headless) {
    try {
      var hit = Hit(x, y);
      if (hit == null || !Allowed(hit)) return;
      var node = hit;
      var ancestor = node;
      for (int depth = 0; depth < 32 && ancestor != null; depth++) {
        if (!Allowed(ancestor) && !CoreHost(ancestor)) return;
        ancestor = walker.GetParent(ancestor, cache);
        if (ancestor != null && Automation.Compare(ancestor, root)) {
          var box = node.Cached.BoundingRectangle;
          bool containsPoint = !box.IsEmpty && x >= box.X && x <= box.X + box.Width &&
            y >= box.Y && y <= box.Y + box.Height;
          var row = Read(node, containsPoint);
          if (row == null) return;
          object pattern;
          bool canActivate = TryGetActivatePattern(node, row.role, headless, out pattern);
          // A visible control may lack a direct UIA pattern. Keep its identity for
          // read-only checks, and fall back to pointer clicking instead of invoking.
          pointerOnly = !canActivate && (headless || row.role == "button");
          if (!pointerOnly && canActivate) {
            target = node;
            targetPattern = pattern;
          }
          controls.Add(row);
          return;
        }
      }
    } catch (ElementNotAvailableException) {
      ClearCache();
      throw;
    } catch (COMException) {
      ClearCache();
      throw;
    }
  }

  bool ProbeRetained(string controlId, bool headless, bool allowBg, bool forSetValue) {
    if (String.IsNullOrEmpty(controlId) || retainedWindow != window) return false;
    AutomationElement node;
    if (!retainedElements.TryGetValue(controlId, out node) || node == null) return false;
    try {
      var current = node.GetUpdatedCache(cache);
      if (current == null || !Allowed(current) || !current.Cached.IsEnabled) {
        retainedElements.Remove(controlId);
        return false;
      }
      var id = Identity(current, current.Cached.ProcessId.ToString());
      if (!String.Equals(id, controlId, StringComparison.Ordinal)) {
        retainedElements.Remove(controlId);
        return false;
      }
      var box = Place.From(current.Cached.BoundingRectangle);
      if (box == null) {
        retainedElements.Remove(controlId);
        return false;
      }
      if (!allowBg) {
        int cx = (int)Math.Floor(box.x + box.width / 2);
        int cy = (int)Math.Floor(box.y + box.height / 2);
        var hwndAt = WindowFromPoint(new Pixel { x = cx, y = cy });
        if (hwndAt == IntPtr.Zero || GetAncestor(hwndAt, 2 /* GA_ROOT */) != handle) return false;
      }
      var row = Read(current, true);
      if (row == null) return false;
      if (forSetValue) {
        if (row.role != "field" && row.role != "combobox") return false;
        object vp;
        bool hasVal = current.TryGetCurrentPattern(ValuePattern.Pattern, out vp) &&
          vp is ValuePattern && !((ValuePattern)vp).Current.IsReadOnly;
        pointerOnly = !hasVal;
        if (hasVal) { target = current; targetPattern = vp; }
        controls.Add(row);
        return true;
      }
      object pattern = null;
      bool canActivate = allowBg
        ? (row.role == "tab" && current.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
        : TryGetActivatePattern(current, row.role, headless, out pattern);
      pointerOnly = !canActivate && (headless || row.role == "button");
      if (!pointerOnly && canActivate) {
        target = current;
        targetPattern = pattern;
        if (allowBg) backgroundTab = true;
      }
      controls.Add(row);
      return true;
    } catch {
      retainedElements.Remove(controlId);
      return false;
    }
  }

  public void ProbeSetValue(string controlId, int x, int y) {
    if (ProbeRetained(controlId, true, false, true)) return;
    try {
      var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
      if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return;
      AutomationElement node;
      using (cache.Activate()) {
        node = AutomationElement.FromPoint(new Point(x, y));
      }
      // Keep Edit controls directly (unlike Hit, which climbs past Edit for buttons).
      for (int i = 0; i < 4 && node != null; i++) {
        var type = node.Cached.ControlType;
        if (type != ControlType.Text && type != ControlType.Image && type != ControlType.Group) break;
        node = walker.GetParent(node, cache);
      }
      if (node == null || !Allowed(node)) return;
      var ancestor = node;
      bool attached = false;
      for (int depth = 0; depth < 32 && ancestor != null; depth++) {
        if (!Allowed(ancestor) && !CoreHost(ancestor)) return;
        ancestor = walker.GetParent(ancestor, cache);
        if (ancestor != null && Automation.Compare(ancestor, root)) {
          attached = true;
          break;
        }
      }
      if (!attached) return;
      var row = Read(node, true);
      if (row == null || (row.role != "field" && row.role != "combobox")) return;
      object vp = null;
      bool hasVal = node.TryGetCurrentPattern(ValuePattern.Pattern, out vp) &&
        vp is ValuePattern && !((ValuePattern)vp).Current.IsReadOnly;
      pointerOnly = !hasVal;
      if (hasVal) {
        target = node;
        targetPattern = vp;
      } else {
        target = null;
        targetPattern = null;
      }
      controls.Add(row);
    } catch (ElementNotAvailableException) {
      ClearCache();
      throw;
    } catch (COMException) {
      ClearCache();
      throw;
    }
  }

  public bool ApplyValue(string text) {
    if (target == null || controls.Count != 1 || !Active()) return false;
    var expected = controls[0];
    if (expected.role != "field" && expected.role != "combobox") return false;
    var current = target.GetUpdatedCache(cache);
    if (current == null || !Allowed(current) || current.Cached.IsPassword ||
        !current.Cached.IsEnabled || !expected.Same(Read(current, true)) || !Active())
      return false;
    var vp = targetPattern as ValuePattern;
    if (vp == null) {
      object raw;
      if (!current.TryGetCurrentPattern(ValuePattern.Pattern, out raw)) return false;
      vp = raw as ValuePattern;
    }
    if (vp == null || vp.Current.IsReadOnly) return false;
    vp.SetValue(text ?? "");
    return true;
  }

  public void ProbeById(string controlId, int x, int y, bool headless) {
    if (ProbeRetained(controlId, headless, false, false)) return;
    Probe(x, y, headless);
  }

  public void ProbeBackgroundTab(string controlId) {
    if (ProbeRetained(controlId, true, true, false)) return;
    if (String.IsNullOrEmpty(controlId)) return;
    int budget = 400;
    var sw = Stopwatch.StartNew();
    var node = FindById(root, controlId, ref budget, sw);
    if (node == null || !Allowed(node)) return;
    var info = node.Cached;
    if (info.ControlType != ControlType.TabItem) return;
    var row = Read(node, true);
    if (row == null || row.role != "tab") return;
    object pattern;
    bool canActivate = node.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern);
    if (!canActivate) return;
    target = node;
    targetPattern = pattern;
    backgroundTab = true;
    pointerOnly = false;
    controls.Add(row);
  }

  public bool Press() { return Activate(false); }
  public bool Activate(bool headless) {
    if (target == null || controls.Count != 1) return false;
    string role = controls[0].role;
    if (!headless && role != "button") return false;
    bool allowBgTab = headless && backgroundTab && role == "tab";
    if (!(allowBgTab ? Alive() : Active())) return false;
    var expected = controls[0];
    if (!allowBgTab) {
      int cx = (int)Math.Floor(expected.x + expected.width / 2);
      int cy = (int)Math.Floor(expected.y + expected.height / 2);
      var hwndAtPoint = WindowFromPoint(new Pixel { x = cx, y = cy });
      if (hwndAtPoint == IntPtr.Zero || GetAncestor(hwndAtPoint, 2 /* GA_ROOT */) != handle)
        return false;
    }
    var current = target.GetUpdatedCache(cache);
    if (!Allowed(current) || !current.Cached.IsEnabled || !expected.Same(Read(current, true)) ||
        !(allowBgTab ? Alive() : Active())) return false;
    object pattern = targetPattern;
    if (pattern == null && !TryGetActivatePattern(target, role, headless, out pattern))
      return false;
    int prevExStyle = 0;
    bool patchedStyle = false;
    if (allowBgTab && GetForegroundWindow() != handle) {
      try {
        prevExStyle = GetWindowLong(handle, -20 /* GWL_EXSTYLE */);
        if ((prevExStyle & 0x08000000) == 0) {
          SetWindowLong(handle, -20, prevExStyle | 0x08000000 /* WS_EX_NOACTIVATE */);
          patchedStyle = true;
        }
      } catch {}
    }
    try {
      if (!headless || role == "button" || role == "link") {
        var inv = pattern as InvokePattern;
        if (inv == null) return false;
        inv.Invoke();
        return true;
      }
      if (role == "checkbox" || role == "switch") {
        var tog = pattern as TogglePattern;
        if (tog == null) return false;
        tog.Toggle();
        return true;
      }
      if (role == "tab" || role == "radio") {
        var sel = pattern as SelectionItemPattern;
        if (sel == null) return false;
        sel.Select();
        if (role == "tab") {
          object selected = target.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
          if (selected is bool && !(bool)selected) {
            System.Threading.Thread.Sleep(25);
            selected = target.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
          }
          if (selected is bool && !(bool)selected) return false;
        }
        return true;
      }
      if (role == "menuitem") {
        var expand = pattern as ExpandCollapsePattern;
        if (expand != null) {
          var st = expand.Current.ExpandCollapseState;
          if (st == ExpandCollapseState.Expanded) expand.Collapse();
          else if (st == ExpandCollapseState.Collapsed) expand.Expand();
          else return false;
          return true;
        }
        var inv = pattern as InvokePattern;
        if (inv != null) {
          inv.Invoke();
          return true;
        }
      }
      return false;
    } finally {
      if (patchedStyle) {
        try { SetWindowLong(handle, -20, prevExStyle); } catch {}
      }
    }
  }
}

#if HELPER_EXE
public sealed class CaptureResult {
  public string image;
  public int width, height;
}

public static class ScreenCapture {
  static readonly System.Drawing.Imaging.ImageCodecInfo JpegEncoder = FindEncoder(
    System.Drawing.Imaging.ImageFormat.Jpeg
  );

  static System.Drawing.Imaging.ImageCodecInfo FindEncoder(System.Drawing.Imaging.ImageFormat format) {
    foreach (var codec in System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders()) {
      if (codec.FormatID == format.Guid) return codec;
    }
    return null;
  }

  public static CaptureResult Grab(
    int x,
    int y,
    int width,
    int height,
    bool hasCrop,
    double cropX,
    double cropY,
    double cropW,
    double cropH,
    int maxDim,
    int quality,
    string format
  ) {
    if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
    int srcX = x, srcY = y, srcW = width, srcH = height;
    if (hasCrop) {
      int cx = (int)Math.Floor((width * cropX) / 1000.0);
      int cy = (int)Math.Floor((height * cropY) / 1000.0);
      int cw = Math.Max(1, (int)Math.Floor((width * cropW) / 1000.0));
      int ch = Math.Max(1, (int)Math.Floor((height * cropH) / 1000.0));
      if (cx < 0) cx = 0;
      if (cy < 0) cy = 0;
      if (cx >= width) cx = width - 1;
      if (cy >= height) cy = height - 1;
      if (cx + cw > width) cw = width - cx;
      if (cy + ch > height) ch = height - cy;
      srcX = x + cx;
      srcY = y + cy;
      srcW = Math.Max(1, cw);
      srcH = Math.Max(1, ch);
    }

    bool usePng = hasCrop || String.Equals(format, "png", StringComparison.OrdinalIgnoreCase);
    int limit = maxDim > 0 ? Math.Max(64, Math.Min(8192, maxDim)) : 1440;
    double scale = usePng ? 1.0 : Math.Min(1.0, (double)limit / Math.Max(srcW, srcH));
    int outW = Math.Max(1, (int)Math.Round(srcW * scale));
    int outH = Math.Max(1, (int)Math.Round(srcH * scale));

    using (var raw = new System.Drawing.Bitmap(srcW, srcH, System.Drawing.Imaging.PixelFormat.Format24bppRgb)) {
      using (var g = System.Drawing.Graphics.FromImage(raw)) {
        g.CopyFromScreen(
          srcX,
          srcY,
          0,
          0,
          new System.Drawing.Size(srcW, srcH),
          System.Drawing.CopyPixelOperation.SourceCopy
        );
      }

      System.Drawing.Bitmap target = raw;
      System.Drawing.Bitmap resized = null;
      try {
        if (outW != srcW || outH != srcH) {
          resized = new System.Drawing.Bitmap(outW, outH, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
          using (var g = System.Drawing.Graphics.FromImage(resized)) {
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
            g.CompositingQuality = System.Drawing.Drawing2D.CompositingQuality.HighSpeed;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighSpeed;
            g.DrawImage(raw, 0, 0, outW, outH);
          }
          target = resized;
        }
        using (var ms = new System.IO.MemoryStream()) {
          if (usePng) {
            target.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
            return new CaptureResult {
              image = "data:image/png;base64," + Convert.ToBase64String(ms.ToArray()),
              width = outW,
              height = outH
            };
          }
          int q = quality >= 1 && quality <= 100 ? quality : 78;
          if (JpegEncoder == null) {
            target.Save(ms, System.Drawing.Imaging.ImageFormat.Jpeg);
          } else {
            using (var encParams = new System.Drawing.Imaging.EncoderParameters(1))
            using (var qParam = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)q)) {
              encParams.Param[0] = qParam;
              target.Save(ms, JpegEncoder, encParams);
            }
          }
          return new CaptureResult {
            image = "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray()),
            width = outW,
            height = outH
          };
        }
      } finally {
        if (resized != null) resized.Dispose();
      }
    }
  }
}

public sealed class OcrRect {
  public int left, top, right, bottom;
}

public sealed class OcrWord {
  public string text;
  public double confidence;
  public OcrRect rect;
  public int flags;
}

#if WINRT_OCR
public static class WinRtOcr {
  static Windows.Media.Ocr.OcrEngine cachedEngine;
  static bool initialized;

  static Windows.Media.Ocr.OcrEngine GetEngine() {
    if (initialized) return cachedEngine;
    initialized = true;
    try {
      cachedEngine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();
    } catch {
      cachedEngine = null;
    }
    if (cachedEngine == null) {
      try {
        cachedEngine = Windows.Media.Ocr.OcrEngine.TryCreateFromLanguage(
          new Windows.Globalization.Language("en-US")
        );
      } catch {
        cachedEngine = null;
      }
    }
    return cachedEngine;
  }

  static List<OcrWord> RecognizeBuffer(
    Windows.Media.Ocr.OcrEngine engine,
    byte[] bytes,
    int width,
    int height,
    int offsetX,
    int offsetY
  ) {
    var words = new List<OcrWord>();
    Windows.Storage.Streams.IBuffer buffer;
    using (var writer = new Windows.Storage.Streams.DataWriter()) {
      writer.WriteBytes(bytes);
      buffer = writer.DetachBuffer();
    }
    using (var bmp = Windows.Graphics.Imaging.SoftwareBitmap.CreateCopyFromBuffer(
      buffer,
      Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8,
      width,
      height,
      Windows.Graphics.Imaging.BitmapAlphaMode.Premultiplied
    )) {
      var op = engine.RecognizeAsync(bmp);
      try {
        using (var done = new System.Threading.ManualResetEventSlim(false)) {
          op.Completed = delegate { done.Set(); };
          if (!done.Wait(5000)) {
            try { op.Cancel(); } catch {}
            return words;
          }
        }
        var result = op.GetResults();
        if (result == null || result.Lines == null) return words;
        foreach (var line in result.Lines) {
          if (line == null || line.Words == null) continue;
          int count = line.Words.Count;
          for (int i = 0; i < count; i++) {
            var word = line.Words[i];
            var r = word.BoundingRect;
            words.Add(new OcrWord {
              text = word.Text ?? "",
              confidence = 0.95,
              rect = new OcrRect {
                left = offsetX + (int)Math.Floor(r.X),
                top = offsetY + (int)Math.Floor(r.Y),
                right = offsetX + (int)Math.Ceiling(r.X + r.Width),
                bottom = offsetY + (int)Math.Ceiling(r.Y + r.Height)
              },
              flags = i == count - 1 ? 2 : 0
            });
          }
        }
      } finally {
        try { op.Close(); } catch {}
      }
    }
    return words;
  }

  static byte[] CropBgra(byte[] src, int srcWidth, int x, int y, int cropW, int cropH) {
    int srcStride = srcWidth * 4;
    int dstStride = cropW * 4;
    var dst = new byte[dstStride * cropH];
    for (int row = 0; row < cropH; row++) {
      Buffer.BlockCopy(src, (y + row) * srcStride + x * 4, dst, row * dstStride, dstStride);
    }
    return dst;
  }

  static bool SameOcrWord(OcrWord a, OcrWord b) {
    if (a == null || b == null || a.rect == null || b.rect == null) return false;
    string ta = (a.text ?? "").Trim();
    string tb = (b.text ?? "").Trim();
    if (!String.Equals(ta, tb, StringComparison.OrdinalIgnoreCase)) return false;
    double acx = (a.rect.left + a.rect.right) / 2.0;
    double acy = (a.rect.top + a.rect.bottom) / 2.0;
    double bcx = (b.rect.left + b.rect.right) / 2.0;
    double bcy = (b.rect.top + b.rect.bottom) / 2.0;
    double dx = acx - bcx;
    double dy = acy - bcy;
    if (dx * dx + dy * dy <= 144.0) return true;
    int ix1 = Math.Max(a.rect.left, b.rect.left);
    int iy1 = Math.Max(a.rect.top, b.rect.top);
    int ix2 = Math.Min(a.rect.right, b.rect.right);
    int iy2 = Math.Min(a.rect.bottom, b.rect.bottom);
    if (ix2 <= ix1 || iy2 <= iy1) return false;
    double inter = (double)(ix2 - ix1) * (iy2 - iy1);
    double areaA = (double)Math.Max(1, a.rect.right - a.rect.left) * Math.Max(1, a.rect.bottom - a.rect.top);
    double areaB = (double)Math.Max(1, b.rect.right - b.rect.left) * Math.Max(1, b.rect.bottom - b.rect.top);
    return inter >= 0.5 * Math.Min(areaA, areaB);
  }

  static void MergeTileWords(List<OcrWord> target, List<OcrWord> incoming) {
    if (incoming == null || incoming.Count == 0) return;
    int existingCount = target.Count;
    OcrWord lastKeptInLine = null;
    for (int i = 0; i < incoming.Count; i++) {
      var w = incoming[i];
      bool isLineEnd = (w.flags & 2) != 0;
      bool dup = false;
      for (int j = 0; j < existingCount; j++) {
        if (SameOcrWord(target[j], w)) {
          dup = true;
          break;
        }
      }
      if (dup) {
        if (isLineEnd && lastKeptInLine != null) lastKeptInLine.flags |= 2;
        if (isLineEnd) lastKeptInLine = null;
        continue;
      }
      target.Add(w);
      lastKeptInLine = isLineEnd ? null : w;
    }
  }

  static byte[] UpscaleBgra2x(byte[] src, int width, int height) {
    int upW = width * 2;
    int upH = height * 2;
    using (var srcBmp = new System.Drawing.Bitmap(width, height, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
    using (var dstBmp = new System.Drawing.Bitmap(upW, upH, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) {
      var fullSrc = new System.Drawing.Rectangle(0, 0, width, height);
      var srcData = srcBmp.LockBits(fullSrc, System.Drawing.Imaging.ImageLockMode.WriteOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
      try {
        Marshal.Copy(src, 0, srcData.Scan0, width * height * 4);
      } finally {
        srcBmp.UnlockBits(srcData);
      }
      using (var g = System.Drawing.Graphics.FromImage(dstBmp)) {
        g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighQuality;
        g.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
        using (var wrap = new System.Drawing.Imaging.ImageAttributes()) {
          wrap.SetWrapMode(System.Drawing.Drawing2D.WrapMode.TileFlipXY);
          g.DrawImage(srcBmp, new System.Drawing.Rectangle(0, 0, upW, upH), 0, 0, width, height, System.Drawing.GraphicsUnit.Pixel, wrap);
        }
      }
      var fullDst = new System.Drawing.Rectangle(0, 0, upW, upH);
      var dstData = dstBmp.LockBits(fullDst, System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
      try {
        var outBytes = new byte[upW * upH * 4];
        Marshal.Copy(dstData.Scan0, outBytes, 0, outBytes.Length);
        return outBytes;
      } finally {
        dstBmp.UnlockBits(dstData);
      }
    }
  }

  public static List<OcrWord> Recognize(int width, int height, string bgraBase64) {
    var words = new List<OcrWord>();
    if (width <= 0 || height <= 0 || String.IsNullOrEmpty(bgraBase64)) return words;
    var engine = GetEngine();
    if (engine == null) return words;
    byte[] bytes = Convert.FromBase64String(bgraBase64);
    int expected = checked(width * height * 4);
    if (bytes.Length < expected) return words;
    if (bytes.Length > expected) {
      var trimmed = new byte[expected];
      Buffer.BlockCopy(bytes, 0, trimmed, 0, expected);
      bytes = trimmed;
    }
    words = RecognizeBuffer(engine, bytes, width, height, 0, 0);
    if (words.Count == 0 && width >= 640 && height >= 480) {
      int halfW = width / 2;
      int halfH = height / 2;
      int padX = Math.Min(64, halfW / 4);
      int padY = Math.Min(64, halfH / 4);
      int[][] tiles = new int[][] {
        new int[] { 0, 0, halfW + padX, halfH + padY },
        new int[] { halfW - padX, 0, width - (halfW - padX), halfH + padY },
        new int[] { 0, halfH - padY, halfW + padX, height - (halfH - padY) },
        new int[] { halfW - padX, halfH - padY, width - (halfW - padX), height - (halfH - padY) },
      };
      for (int t = 0; t < tiles.Length; t++) {
        int tx = tiles[t][0], ty = tiles[t][1], tw = tiles[t][2], th = tiles[t][3];
        if (tw <= 0 || th <= 0) continue;
        byte[] tileBytes = CropBgra(bytes, width, tx, ty, tw, th);
        var tileWords = RecognizeBuffer(engine, tileBytes, tw, th, tx, ty);
        MergeTileWords(words, tileWords);
      }
    }
    if (words.Count == 0 && width >= 16 && height >= 16 && width <= 1200 && height <= 1200) {
      try {
        byte[] upBytes = UpscaleBgra2x(bytes, width, height);
        var upWords = RecognizeBuffer(engine, upBytes, width * 2, height * 2, 0, 0);
        for (int i = 0; i < upWords.Count; i++) {
          var w = upWords[i];
          if (w == null || w.rect == null) continue;
          int left = Math.Max(0, w.rect.left / 2);
          int top = Math.Max(0, w.rect.top / 2);
          int right = Math.Min(width, (w.rect.right + 1) / 2);
          int bottom = Math.Min(height, (w.rect.bottom + 1) / 2);
          if (right <= left) right = Math.Min(width, left + 1);
          if (bottom <= top) bottom = Math.Min(height, top + 1);
          w.rect.left = left;
          w.rect.top = top;
          w.rect.right = right;
          w.rect.bottom = bottom;
          words.Add(w);
        }
      } catch {}
    }
    return words;
  }
}
#endif

public static class OpenskyHelperMain {
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr context);

  static bool ReadBool(Dictionary<string, object> map, string key) {
    object v;
    if (map == null || !map.TryGetValue(key, out v) || v == null) return false;
    if (v is bool) return (bool)v;
    return false;
  }

  static int ReadInt(Dictionary<string, object> map, string key, int fallback = 0) {
    object v;
    if (map == null || !map.TryGetValue(key, out v) || v == null) return fallback;
    try {
      return Convert.ToInt32(v);
    } catch {
      return fallback;
    }
  }

  static double ReadDouble(Dictionary<string, object> map, string key, double fallback = 0) {
    object v;
    if (map == null || !map.TryGetValue(key, out v) || v == null) return fallback;
    try {
      return Convert.ToDouble(v);
    } catch {
      return fallback;
    }
  }

  static string ReadString(Dictionary<string, object> map, string key) {
    object v;
    if (map == null || !map.TryGetValue(key, out v) || v == null) return "";
    return v as string ?? "";
  }

  const int MaxLineChars = 32 * 1024 * 1024;

  static string ReadBoundedLine(System.IO.TextReader reader, int maxChars, out bool tooLong) {
    tooLong = false;
    var sb = new StringBuilder(256);
    while (true) {
      int ch = reader.Read();
      if (ch == -1) return sb.Length == 0 ? null : sb.ToString();
      if (ch == '\n') {
        if (sb.Length > 0 && sb[sb.Length - 1] == '\r') sb.Length -= 1;
        return sb.ToString();
      }
      if (sb.Length >= maxChars) {
        tooLong = true;
        while (ch != -1 && ch != '\n') ch = reader.Read();
        return null;
      }
      sb.Append((char)ch);
    }
  }

  [MTAThread]
  public static void Main() {
    try {
      SetProcessDpiAwarenessContext(new IntPtr(-4));
    } catch {}
    var utf8 = new UTF8Encoding(false);
    Console.InputEncoding = utf8;
    Console.OutputEncoding = utf8;
    var writer = new System.IO.StreamWriter(Console.OpenStandardOutput(), utf8);
    writer.AutoFlush = true;
    var json = new System.Web.Script.Serialization.JavaScriptSerializer();
    json.MaxJsonLength = 32 * 1024 * 1024;

    while (true) {
      bool tooLong;
      string line = ReadBoundedLine(Console.In, MaxLineChars, out tooLong);
      if (tooLong) {
        writer.WriteLine("null");
        continue;
      }
      if (line == null) return;
      Dictionary<string, object> request;
      try {
        request = json.DeserializeObject(line) as Dictionary<string, object>;
      } catch {
        writer.WriteLine("null");
        continue;
      }
      if (request == null) {
        writer.WriteLine("null");
        continue;
      }
      try {
        if (ReadBool(request, "warm")) {
          try { ActiveWindow.Load(); } catch {}
          writer.WriteLine("true");
          continue;
        }
        if (ReadBool(request, "trim")) {
          writer.WriteLine(ActiveWindow.TrimMemory() ? "true" : "false");
          continue;
        }
        int self = ReadInt(request, "self");
        if (ReadBool(request, "ime")) {
          bool composing = self > 0 && ImeProbe.IsComposing(self);
          writer.WriteLine(composing ? "true" : "false");
          continue;
        }
        if (ReadBool(request, "focus")) {
          FocusInfo focus = null;
          if (self > 0) {
            try { focus = ActiveWindow.Focus(self); } catch {}
          }
          writer.WriteLine(focus == null ? "null" : json.Serialize(focus));
          continue;
        }
        if (ReadBool(request, "capture")) {
          object cropObj;
          Dictionary<string, object> crop = null;
          if (request.TryGetValue("crop", out cropObj))
            crop = cropObj as Dictionary<string, object>;
          bool hasCrop = crop != null;
          var shot = ScreenCapture.Grab(
            ReadInt(request, "x"),
            ReadInt(request, "y"),
            ReadInt(request, "width"),
            ReadInt(request, "height"),
            hasCrop,
            hasCrop ? ReadDouble(crop, "x") : 0,
            hasCrop ? ReadDouble(crop, "y") : 0,
            hasCrop ? ReadDouble(crop, "w") : 1000,
            hasCrop ? ReadDouble(crop, "h") : 1000,
            ReadInt(request, "maxDim", 1440),
            ReadInt(request, "quality", 78),
            ReadString(request, "format")
          );
          writer.WriteLine(shot == null ? "null" : json.Serialize(shot));
          line = null;
          request = null;
          continue;
        }
        if (ReadBool(request, "ocr")) {
#if WINRT_OCR
          int ocrW = ReadInt(request, "width");
          int ocrH = ReadInt(request, "height");
          string ocrBgra = ReadString(request, "bgra");
          line = null;
          request = null;
          List<OcrWord> words = null;
          try {
            words = WinRtOcr.Recognize(ocrW, ocrH, ocrBgra);
            writer.WriteLine(json.Serialize(words));
          } catch {
            writer.WriteLine("[]");
          } finally {
            ocrBgra = null;
            words = null;
            ActiveWindow.TrimMemory();
          }
#else
          line = null;
          request = null;
          writer.WriteLine("[]");
#endif
          continue;
        }

        string window = ReadString(request, "window");
        bool headless = ReadBool(request, "headless");
        bool isSetValue = ReadBool(request, "setValue");
        bool allowBgTab = headless && !isSetValue && ReadBool(request, "allowBackgroundTab");
        string controlId = ReadString(request, "controlId");
        var view = allowBgTab && !String.IsNullOrEmpty(window)
          ? new ActiveWindow(self, window)
          : new ActiveWindow(self);
        bool ok = true;
        if (!String.IsNullOrEmpty(window)) {
          if (!String.Equals(window, view.window, StringComparison.Ordinal)) ok = false;
          else if (isSetValue) {
            view.ProbeSetValue(controlId, ReadInt(request, "x"), ReadInt(request, "y"));
          } else if (allowBgTab && !String.IsNullOrEmpty(controlId) && view.backgroundTab) {
            view.ProbeBackgroundTab(controlId);
          } else if (!String.IsNullOrEmpty(controlId)) {
            view.ProbeById(controlId, ReadInt(request, "x"), ReadInt(request, "y"), headless);
            if (allowBgTab && view.controls.Count == 0) {
              view.ProbeBackgroundTab(controlId);
            }
          } else {
            view.Probe(ReadInt(request, "x"), ReadInt(request, "y"), headless);
          }
        } else if (ReadBool(request, "probe")) {
          view.Probe(ReadInt(request, "x"), ReadInt(request, "y"), false);
        } else {
          view.Walk(
            ReadBool(request, "named"),
            ReadString(request, "mode"),
            ReadString(request, "rootId")
          );
        }
        bool validWindow = allowBgTab && view.backgroundTab ? view.Alive() : view.Active();
        if (!ok || !validWindow) {
          writer.WriteLine("null");
          continue;
        }
        writer.WriteLine(json.Serialize(view));
        if (ReadBool(request, "press") && !view.pointerOnly) {
          string ack = Console.ReadLine();
          if (String.Equals(ack, "invoke", StringComparison.Ordinal)) {
            writer.WriteLine(view.Activate(headless) ? "true" : "false");
          }
        } else if (isSetValue && !view.pointerOnly) {
          string ackLine = Console.ReadLine();
          if (ackLine != null) {
            var ack = json.DeserializeObject(ackLine) as Dictionary<string, object>;
            if (ack != null && String.Equals(ReadString(ack, "cmd"), "setvalue", StringComparison.Ordinal)) {
              writer.WriteLine(view.ApplyValue(ReadString(ack, "text")) ? "true" : "false");
            } else {
              writer.WriteLine("false");
            }
          }
        }
      } catch {
        writer.WriteLine("null");
      }
      line = null;
      request = null;
    }
  }
}
#endif
