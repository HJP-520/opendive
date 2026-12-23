const { spawn } = require("node:child_process");
const { win32: path } = require("node:path");
const { cleanName, containerRoles, focusData } = require("./map");

// Windows PowerShell ships with the .NET Framework UI Automation client. Keep
// it out of Electron's UI thread: a single provider call can block indefinitely.
// This entire command is constant. Only a PID, window token, point and (after
// verifying the response) a fixed acknowledgement ever travel over stdin.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
# Use the installed .NET Framework's WPF assemblies directly. A name-only
# Add-Type can spend the entire input deadline searching for a module.
$wpf = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'WPF')
$references = foreach ($lib in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
  $file = [IO.Path]::Combine($wpf, $lib + '.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $file
}
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
$uiaSource = @'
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

  public static Place From(Rect box) {
    return box.IsEmpty || box.Width < 1 || box.Height < 1 ? null :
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
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out WindowRect rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(
    IntPtr window, int attribute, out WindowRect rect, int size);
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
  readonly IntPtr handle;
  readonly int owner, self;
  readonly AutomationElement root;
  readonly CacheRequest cache = new CacheRequest();
  readonly TreeWalker walker = TreeWalker.ControlViewWalker;
  readonly Stopwatch timer = Stopwatch.StartNew();
  int remaining = 320;
  AutomationElement target;

  static string Identity(AutomationElement element, string prefix) {
    int[] id = element.GetRuntimeId();
    if (id == null || id.Length == 0) throw new InvalidOperationException();
    using (var sha = SHA256.Create()) {
      var bytes = Encoding.UTF8.GetBytes(prefix + ":" + String.Join(".", id));
      return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }
  }

  public ActiveWindow(int self) {
    this.self = self;
    // PER_MONITOR_AWARE_V2 keeps the native hit test in UIA physical pixels.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException();
    handle = GetForegroundWindow();
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner == self || owner <= 0 || !Active()) throw new InvalidOperationException();
    root = AutomationElement.FromHandle(handle);
    if (root.Current.ProcessId == self || root.Current.IsPassword || root.Current.IsOffscreen)
      throw new InvalidOperationException();
    using (var app = Process.GetProcessById(owner))
      window = Identity(root, owner + ":" + app.StartTime.Ticks + ":" + handle);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.ClassNameProperty);
    cache.Add(AutomationElement.ProcessIdProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
  }

  public bool Active() {
    int pid;
    return handle != IntPtr.Zero && GetForegroundWindow() == handle &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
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
    // GetWindowRect includes invisible resize borders on maximized windows.
    // DWM reports the visible frame in the same physical screen coordinates.
    WindowRect outer, visible;
    if (IsZoomed(view.handle) && GetWindowRect(view.handle, out outer) &&
        DwmGetWindowAttribute(view.handle, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
          out visible, Marshal.SizeOf(typeof(WindowRect))) == 0) {
      info.outer = outer.Box();
      info.visible = visible.Box();
    }
    return view.Active() ? info : null;
  }

  bool Allowed(AutomationElement element) {
    var info = element.Cached;
    var type = info.ControlType;
    return info.ProcessId > 0 && info.ProcessId != self && info.IsEnabled && !info.IsPassword && !info.IsOffscreen &&
      type != ControlType.Spinner &&
      type != ControlType.Window;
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

  AutomationElement Hit(int x, int y) {
    var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
    if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return null;
    AutomationElement element;
    using (cache.Activate()) {
      element = AutomationElement.FromPoint(new Point(x, y));
    }
    // A button's caption or icon can be the deepest element at its center.
    for (int i = 0; i < 4 && element != null; i++) {
      var type = element.Cached.ControlType;
      if (type != ControlType.Text && type != ControlType.Image) return element;
      element = walker.GetParent(element, cache);
    }
    return null;
  }

  // Ignore UIA defaults. A missing pattern must never look like "off".
  static bool? State(AutomationElement element, string role) {
    if (role == "checkbox" || role == "switch") {
      var value = element.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (value is ToggleState) {
        if ((ToggleState)value == ToggleState.On) return true;
        if ((ToggleState)value == ToggleState.Off) return false;
      }
    } else if (role == "radio" || role == "tab") {
      return element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true) as bool?;
    } else if (role == "menuitem") {
      var value = element.GetCurrentPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
      if (value is ExpandCollapseState) {
        if ((ExpandCollapseState)value == ExpandCollapseState.Expanded) return true;
        if ((ExpandCollapseState)value == ExpandCollapseState.Collapsed) return false;
      }
    }
    return null;
  }

  ControlInfo Read(AutomationElement element) {
    var info = element.Cached;
    string role = Role(info.ControlType);
    var box = info.BoundingRectangle;
    if (role == null || box.IsEmpty || box.Width < 1 || box.Height < 1) return null;
    int x = checked((int)Math.Floor(box.X + box.Width / 2));
    int y = checked((int)Math.Floor(box.Y + box.Height / 2));
    var hit = Hit(x, y);
    if (hit == null || !Automation.Compare(element, hit)) return null;
    if (role == "button" && (bool)element.GetCurrentPropertyValue(AutomationElement.IsTogglePatternAvailableProperty))
      role = "switch";
    // Never cache Name across the tree or inspect text/value patterns.
    string name = element.Current.Name;
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      state = State(element, role),
      x = box.X, y = box.Y, width = box.Width, height = box.Height
    };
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
    var box = info.BoundingRectangle;
    if (role == null || box.IsEmpty || box.Width < 8 || box.Height < 8) return null;
    string name = element.Current.Name;
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    int count = 0;
    try {
      var child = walker.GetFirstChild(element, cache);
      while (child != null && count < 64) {
        try {
          if (Allowed(child) || CoreHost(child)) count++;
        } catch (ElementNotAvailableException) {}
        try {
          child = walker.GetNextSibling(child, cache);
        } catch (ElementNotAvailableException) {
          break;
        }
      }
    } catch {}
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      childCount = count,
      x = box.X, y = box.Y, width = box.Width, height = box.Height
    };
  }

  AutomationElement FindById(AutomationElement parent, string rootId, ref int budget, Stopwatch sw) {
    if (parent == null || budget <= 0 || sw.ElapsedMilliseconds >= 400) return null;
    AutomationElement node;
    try {
      node = walker.GetFirstChild(parent, cache);
    } catch (ElementNotAvailableException) {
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
      } catch (ElementNotAvailableException) {}
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (ElementNotAvailableException) {
        break;
      }
    }
    return null;
  }

  public void Walk() { Visit(root, 0, false); }
  public void Walk(bool named) { Visit(root, 0, named); }
  public void Walk(bool named, string mode, string rootId) {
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
    } catch (ElementNotAvailableException) {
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
      } catch (ElementNotAvailableException) {}
      if (Done(false, 64)) return;
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (ElementNotAvailableException) {
        break;
      }
    }
  }

  void Visit(AutomationElement parent, int depth, bool named) {
    if (Done(named) || (!named && depth >= 32)) return;
    AutomationElement node;
    try {
      node = walker.GetFirstChild(parent, cache);
    } catch (ElementNotAvailableException) {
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
      } catch (ElementNotAvailableException) {}
      if (Done(named)) return;
      try {
        node = walker.GetNextSibling(node, cache);
      } catch (ElementNotAvailableException) {
        break;
      }
    }
  }

  static bool CanActivate(AutomationElement node, string role, bool headless) {
    object pattern;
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
    var hit = Hit(x, y);
    if (hit == null || !Allowed(hit)) return;
    var node = hit;
    var ancestor = node;
    for (int depth = 0; depth < 32 && ancestor != null; depth++) {
      if (!Allowed(ancestor) && !CoreHost(ancestor)) return;
      ancestor = walker.GetParent(ancestor, cache);
      if (ancestor != null && Automation.Compare(ancestor, root)) {
        var row = Read(node);
        if (row == null) return;
        // A visible control may lack a direct UIA pattern. Keep its identity for
        // read-only checks, and fall back to pointer clicking instead of invoking.
        pointerOnly = !CanActivate(node, row.role, headless) && (headless || row.role == "button");
        if (!pointerOnly && CanActivate(node, row.role, headless)) target = node;
        controls.Add(row);
        return;
      }
    }
  }

  public bool Press() { return Activate(false); }
  public bool Activate(bool headless) {
    if (target == null || controls.Count != 1) return false;
    string role = controls[0].role;
    if (!headless && role != "button") return false;
    var current = target.GetUpdatedCache(cache);
    if (!Allowed(current) || !controls[0].Same(Read(current)) ||
        !current.Current.IsEnabled || !Active()) return false;
    object pattern;
    if (!headless || role == "button" || role == "link") {
      if (!target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return false;
      ((InvokePattern)pattern).Invoke();
      return true;
    }
    if (role == "checkbox" || role == "switch") {
      if (!target.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) return false;
      ((TogglePattern)pattern).Toggle();
      return true;
    }
    if (role == "tab" || role == "radio") {
      if (!target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) return false;
      ((SelectionItemPattern)pattern).Select();
      return true;
    }
    if (role == "menuitem") {
      if (target.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) {
        var expand = (ExpandCollapsePattern)pattern;
        var st = expand.Current.ExpandCollapseState;
        if (st == ExpandCollapseState.Expanded) expand.Collapse();
        else if (st == ExpandCollapseState.Collapsed) expand.Expand();
        else return false;
        return true;
      }
      if (target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) {
        ((InvokePattern)pattern).Invoke();
        return true;
      }
    }
    return false;
  }
}
'@
$loaded = $false
if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  try {
    $cacheDir = [IO.Path]::Combine($env:LOCALAPPDATA, 'Opensky', 'cache')
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $hashBytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($uiaSource))
      $hash = [BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant().Substring(0, 16)
    } finally {
      $sha.Dispose()
    }
    $dll = [IO.Path]::Combine($cacheDir, "opensky-uia-$hash.dll")
    if (-not (Test-Path -LiteralPath $dll)) {
      [void][IO.Directory]::CreateDirectory($cacheDir)
      $tmp = [IO.Path]::Combine($cacheDir, "opensky-uia-$hash-$([Guid]::NewGuid().ToString('N')).dll")
      Add-Type -OutputAssembly $tmp -ReferencedAssemblies $references -TypeDefinition $uiaSource
      try {
        [IO.File]::Move($tmp, $dll)
      } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path -LiteralPath $dll) {
      [void][Reflection.Assembly]::LoadFrom($dll)
      $loaded = $null -ne ('ActiveWindow' -as [type])
    }
  } catch {
    $loaded = $false
  }
}
if (-not $loaded) {
  Add-Type -ReferencedAssemblies $references -TypeDefinition $uiaSource
}
while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { exit 0 }
  $request = ConvertFrom-Json -InputObject $line
  try {
    if ($request.warm) {
      $writer.WriteLine('true')
      continue
    }
    if ($request.ime) {
      $composing = $false
      if ($request.self) { try { $composing = [ImeProbe]::IsComposing([int]$request.self) } catch {} }
      $writer.WriteLine($composing.ToString().ToLowerInvariant())
      continue
    }
    if ($request.focus) {
      $focus = $null
      if ($request.self) { try { $focus = [ActiveWindow]::Focus($request.self) } catch {} }
      $writer.WriteLine((ConvertTo-Json -InputObject $focus -Depth 4 -Compress))
      continue
    }
    $view = [ActiveWindow]::new($request.self)
    $ok = $true
    if ($request.window) {
      if ($request.window -cne $view.window) { $ok = $false }
      else { $view.Probe($request.x, $request.y, [bool]$request.headless) }
    } elseif ($request.probe) {
      $view.Probe([int]$request.x, [int]$request.y, $false)
    } else {
      $mode = if ($request.mode) { [string]$request.mode } else { '' }
      $rootId = if ($request.rootId) { [string]$request.rootId } else { '' }
      $view.Walk([bool]$request.named, $mode, $rootId)
    }
    if (-not $ok -or -not $view.Active()) {
      $writer.WriteLine('null')
      continue
    }
    $writer.WriteLine((ConvertTo-Json -InputObject $view -Depth 4 -Compress))
    if ($request.press -and [Console]::ReadLine() -ceq 'invoke') {
      $writer.WriteLine($view.Activate([bool]$request.headless).ToString().ToLowerInvariant())
    }
  } catch {
    $writer.WriteLine('null')
  }
}
`;

const roles = new Set([
  "button",
  "link",
  "tab",
  "checkbox",
  "radio",
  "menuitem",
  "switch",
  "field",
  "combobox",
  "listitem",
]);
const headlessRoles = new Set([
  "button",
  "link",
  "checkbox",
  "switch",
  "tab",
  "radio",
  "menuitem",
]);
const token = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function item(value, { includeContainers = false } = {}) {
  if (!value) return null;
  const { id, name, role, x, y, width, height, state, childCount } = value;
  const isContainer = containerRoles.has(role);
  if (
    !token(id) ||
    (!roles.has(role) && !(includeContainers && isContainer)) ||
    (state != null && typeof state !== "boolean") ||
    (childCount != null && (!Number.isInteger(childCount) || childCount < 0)) ||
    !cleanName(name) ||
    ![x, y, width, height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000,
    ) ||
    width < 1 ||
    height < 1
  )
    return null;
  return {
    id,
    name,
    role,
    x,
    y,
    width,
    height,
    ...(state != null && { state }),
    ...(isContainer && childCount != null && { childCount }),
  };
}

function snapshotData(value, named, { includeContainers = false } = {}) {
  if (
    !token(value?.window) ||
    !Array.isArray(value.controls) ||
    value.controls.length > (named ? 512 : 96) ||
    (value.truncated !== undefined && typeof value.truncated !== "boolean")
  )
    return null;
  const controls = value.controls
    .map((entry) => item(entry, { includeContainers }))
    .filter(Boolean);
  if (new Set(controls.map((c) => c.id)).size !== controls.length) return null;
  return {
    window: value.window,
    controls,
    ...(value.truncated && { truncated: true }),
  };
}

const rectKeys = new Set(["x", "y", "width", "height"]);
function sameTarget(reply, window, expected) {
  if (
    reply?.window !== window ||
    !Array.isArray(reply.controls) ||
    reply.controls.length !== 1
  )
    return false;
  const current = item(reply.controls[0]);
  return (
    current &&
    current.state === expected.state &&
    Object.keys(expected).every((key) =>
      rectKeys.has(key)
        ? Number.isFinite(current[key]) &&
          Number.isFinite(expected[key]) &&
          Math.abs(current[key] - expected[key]) <= 1.5
        : current[key] === expected[key],
    )
  );
}

function windowsFocus(value) {
  const focus = focusData(value, token);
  if (!focus?.frame || !value?.outer || !value?.visible) return focus;
  // Discard only a border Windows can account for on this exact window.
  // Never trim a field, guess an allowance or clip to the chosen display.
  const { frame, field } = focus;
  if (!Object.keys(frame).every((key) => frame[key] === value.outer[key]))
    return focus;
  const visible = focusData(
    { window: focus.window, frame: value.visible },
    token,
  )?.frame;
  const inside = (a, b) =>
    a.x >= b.x &&
    a.y >= b.y &&
    a.x + a.width <= b.x + b.width &&
    a.y + a.height <= b.y + b.height;
  if (
    visible &&
    inside(visible, frame) &&
    (!value.field || (field && inside(field, visible)))
  )
    focus.frame = visible;
  return focus;
}

function openHelper(start) {
  const { SystemRoot = "C:\\Windows", TEMP, TMP } = process.env;
  const dir = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  return start(
    path.join(dir, "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", script],
    {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      cwd: dir,
      env: {
        SystemRoot,
        WINDIR: SystemRoot,
        TEMP,
        TMP,
        // PowerShell and the .NET compiler need their normal per-user cache
        // directories. Keep provider keys and third-party module paths out.
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        ProgramData: process.env.ProgramData,
        ProgramFiles: process.env.ProgramFiles,
        ComSpec: path.join(SystemRoot, "System32", "cmd.exe"),
        PATH: [path.join(SystemRoot, "System32"), SystemRoot, dir].join(";"),
        PSModulePath: path.join(dir, "Modules"),
      },
    },
  );
}

function createAdapter(
  start = process.platform === "win32" && spawn,
  { persistent = Boolean(start && start === spawn) } = {},
) {
  let worker = null,
    workerReady = false,
    workerBuffer = "",
    pending = null,
    idleTimer = null,
    lastLatencyMs = null,
    lastMethod = null,
    workerQueue = Promise.resolve();

  function prepareRequest(method, options) {
    const {
      window,
      control,
      signal,
      check,
      x,
      y,
      timeoutMs,
      mode,
      rootId,
      headless,
    } = options ?? {};
    const warming = method === "warm";
    const ime = method === "ime";
    const probing = method === "probe";
    const focusing = method === "focus";
    const reading = method === "snapshot" || probing || focusing;
    const press = method === "press";
    const failure = reading ? null : false;
    if (!start || signal?.aborted) return { ok: false, failure };
    const request = { self: process.pid };
    let expected;
    let includeContainers = false;
    if (warming) {
      request.warm = true;
    } else if (ime) {
      request.ime = true;
    } else if (focusing) {
      request.focus = true;
    } else if (probing) {
      if (!Number.isFinite(x) || !Number.isFinite(y))
        return { ok: false, failure };
      request.probe = true;
      request.x = Math.round(x);
      request.y = Math.round(y);
    } else if (reading) {
      if (options?.named === true) request.named = true;
      if (mode === "skeleton") {
        request.mode = "skeleton";
        includeContainers = true;
      }
      if (rootId != null) {
        if (!token(rootId)) return { ok: false, failure };
        request.rootId = rootId;
      }
    } else if (!reading) {
      expected = item(control);
      const allowHeadless = press && headless === true;
      if (
        !token(window) ||
        !expected ||
        (press &&
          (allowHeadless
            ? !headlessRoles.has(expected.role)
            : expected.role !== "button"))
      )
        return { ok: false, failure };
      request.window = window;
      request.x = Math.floor(expected.x + expected.width / 2);
      request.y = Math.floor(expected.y + expected.height / 2);
      request.press = press;
      if (allowHeadless) request.headless = true;
    }
    return {
      ok: true,
      method,
      warming,
      ime,
      reading,
      probing,
      focusing,
      press,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
    };
  }

  function workerActivity(child, active) {
    const fn = active ? "ref" : "unref";
    child?.[fn]?.();
    child?.stdin?.[fn]?.();
    child?.stdout?.[fn]?.();
  }

  function dropWorker(kill = true) {
    clearTimeout(idleTimer);
    idleTimer = null;
    const child = worker;
    worker = null;
    workerReady = false;
    workerBuffer = "";
    if (kill && child && child.exitCode === null) child.kill();
  }

  function ensureWorker() {
    if (worker && worker.exitCode === null && !worker.killed) return worker;
    workerBuffer = "";
    const child = openHelper(start);
    worker = child;
    const abortWorker = () => {
      if (worker !== child) return;
      const current = pending;
      dropWorker(false);
      current?.fail();
    };
    child.once("error", abortWorker);
    child.stdin.once("error", abortWorker);
    child.stdout.once("error", abortWorker);
    child.once("close", abortWorker);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (worker !== child || !pending) {
        if (worker === child) dropWorker(true);
        return;
      }
      workerBuffer += chunk;
      if (workerBuffer.length > 96 * 1024) return pending.fail(true);
      let nl;
      while (
        worker === child &&
        pending &&
        (nl = workerBuffer.indexOf("\n")) !== -1
      ) {
        const line = workerBuffer.slice(0, nl);
        workerBuffer = workerBuffer.slice(nl + 1);
        pending.onLine(line);
      }
    });
    return child;
  }

  function runPersistent(spec) {
    const {
      method,
      warming,
      ime,
      reading,
      probing,
      focusing,
      press,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
    } = spec;
    const job = () =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(failure);
        clearTimeout(idleTimer);
        idleTimer = null;
        const cold = !worker || worker.exitCode !== null || worker.killed;
        const timeout =
          cold || warming
            ? Math.max(40, Math.min(4800, timeoutMs ?? 4800))
            : ime
              ? Math.max(40, Math.min(1850, timeoutMs ?? 250))
              : probing || focusing
                ? Math.max(
                    40,
                    Math.min(1850, timeoutMs ?? (focusing ? 300 : 150)),
                  )
                : 1850;
        const unknown = reading ? null : press ? "unsent" : "late";
        let child,
          checking = false,
          confirmed = false,
          done = false;
        const startedAt = performance.now();
        const deadline = startedAt + timeout;
        const finish = (value, keepAlive = true) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          if (pending?.finish === finish) pending = null;
          lastLatencyMs = Math.round((performance.now() - startedAt) * 10) / 10;
          lastMethod = method;
          if (!keepAlive) {
            dropWorker(true);
          } else if (worker === child && worker.exitCode === null) {
            workerActivity(child, false);
            idleTimer = setTimeout(() => dropWorker(true), 60_000);
            idleTimer.unref?.();
          }
          resolve(value);
        };
        const cancel = () => finish(failure, false);
        const late = () =>
          finish(confirmed || checking || !cold ? failure : unknown, false);
        const timer = setTimeout(late, timeout);
        try {
          child = ensureWorker();
          workerActivity(child, true);
          pending = {
            finish,
            fail: (kill = false) => finish(failure, !kill && false),
            onLine: async (raw) => {
              if (done || checking) return;
              try {
                const reply = JSON.parse(raw);
                workerReady = true;
                if (warming) return finish(reply === true);
                if (ime) return finish(reply === true);
                if (focusing) return finish(windowsFocus(reply));
                if (reading)
                  return finish(
                    snapshotData(reply, request.named, { includeContainers }),
                  );
                if (confirmed) return finish(reply === true);
                if (signal?.aborted || !sameTarget(reply, window, expected))
                  return finish(false, !(press && reply !== null));
                if (!press) return finish(true);
                if (
                  reply.pointerOnly !== undefined &&
                  typeof reply.pointerOnly !== "boolean"
                )
                  return cancel();
                if (check) {
                  checking = true;
                  const allowed = await check().catch(() => false);
                  checking = false;
                  if (allowed === false) return cancel();
                }
                if (done || signal?.aborted) return cancel();
                if (reply.pointerOnly) return finish("pointer", true);
                if (performance.now() >= deadline - 400)
                  return finish(unknown, true);
                confirmed = true;
                child.stdin.write("invoke\n");
              } catch {
                cancel();
              }
            },
          };
          signal?.addEventListener("abort", cancel, { once: true });
          child.stdin.write(JSON.stringify(request) + "\n");
        } catch {
          cancel();
        }
      });
    const runTask = workerQueue.catch(() => {}).then(job);
    workerQueue = runTask;
    return runTask;
  }

  function runSingle(spec) {
    const {
      warming,
      ime,
      reading,
      probing,
      focusing,
      press,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
    } = spec;
    return new Promise((resolve) => {
      let child,
        buffer = "",
        checking = false,
        confirmed = false,
        result,
        done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (child?.exitCode === null) child.kill();
        resolve(value);
      };
      const cancel = () => finish(failure);
      const timeout =
          probing || focusing
            ? Math.max(40, Math.min(1850, timeoutMs ?? 1850))
            : 1850,
        deadline = performance.now() + timeout;
      const timer = setTimeout(cancel, timeout);
      try {
        child = openHelper(start);
        signal?.addEventListener("abort", cancel, { once: true });
        child.once("error", cancel);
        child.stdin.once("error", cancel);
        child.stdout.once("error", cancel);
        child.once("close", (code) =>
          finish(
            code === 0 && result !== undefined && !buffer && !signal?.aborted
              ? result
              : failure,
          ),
        );
        child.stdout.setEncoding("utf8").on("data", async (chunk) => {
          if (done) return;
          buffer += chunk;
          if (checking || buffer.length > 96 * 1024 || result !== undefined)
            return cancel();
          if (!buffer.includes("\n")) return;
          try {
            const reply = JSON.parse(buffer);
            buffer = "";
            if (warming) return (result = reply === true);
            if (ime) return (result = reply === true);
            if (focusing) return (result = windowsFocus(reply));
            if (reading)
              return (result = snapshotData(reply, request.named, {
                includeContainers,
              }));
            if (confirmed) return (result = reply === true);
            if (signal?.aborted || !sameTarget(reply, window, expected))
              return cancel();
            if (!press) return (result = true);
            if (
              reply.pointerOnly !== undefined &&
              typeof reply.pointerOnly !== "boolean"
            )
              return cancel();

            // A user may take over while PowerShell or a provider starts.
            if (check) {
              checking = true;
              if ((await check()) === false) return cancel();
              checking = false;
            }
            if (done || signal?.aborted) return cancel();
            if (reply.pointerOnly) return finish("pointer");
            if (performance.now() >= deadline) return cancel();
            confirmed = true;
            child.stdin.end("invoke\n");
          } catch {
            cancel();
          }
        });
        const line = JSON.stringify(request) + "\n";
        if (press) child.stdin.write(line);
        else child.stdin.end(line);
      } catch {
        cancel();
      }
    });
  }

  function run(method, options) {
    const spec = prepareRequest(method, options);
    if (!spec.ok) return Promise.resolve(spec.failure);
    return persistent ? runPersistent(spec) : runSingle(spec);
  }
  function warm(signal) {
    if (!start || !persistent) return;
    if (worker && workerReady && worker.exitCode === null && !worker.killed)
      return;
    const deadline = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(4800)])
      : AbortSignal.timeout(4800);
    const spec = prepareRequest("warm", { signal: deadline, timeoutMs: 4800 });
    if (!spec.ok) return;
    return runPersistent(spec).then(Boolean);
  }
  return {
    snapshot: (options) => run("snapshot", options),
    probe: (options) => run("probe", options),
    focus: (options) => run("focus", options),
    ime: (options) => run("ime", options),
    matches: (options) => run("matches", options),
    press: (options) => run("press", options),
    warm,
    close: ({ keepWarm } = {}) => {
      if (!keepWarm) dropWorker(true);
    },
    stats: () => ({
      persistent,
      ready: Boolean(
        worker && workerReady && worker.exitCode === null && !worker.killed,
      ),
      pid: worker && worker.exitCode === null ? worker.pid : null,
      lastLatencyMs,
      lastMethod,
    }),
    dispose: () => dropWorker(true),
  };
}

module.exports = { createAdapter, windowsFocus, ...createAdapter() };
