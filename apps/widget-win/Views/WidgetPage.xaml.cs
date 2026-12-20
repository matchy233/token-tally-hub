using System.Text.Json;
using BeWidgets.Widget;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using TokenTallyWidget.Models;
using TokenTallyWidget.Services;

namespace TokenTallyWidget.Views;

/// <summary>
/// Main BeWidgets surface hosting WebView2 pointed at Hub's read-only `/widget` page.
/// </summary>
public sealed partial class WidgetPage : WidgetPageBase
{
    private bool _webViewReady;
    private string? _activeScriptId;
    private Uri? _allowedOrigin;

    public WidgetPage()
    {
        InitializeComponent();
    }

    private static CustomSettings Settings =>
        WidgetApplication.CustomSettings as CustomSettings ?? new CustomSettings();

    public override void InitializeControl()
    {
        ApplyChromeStyle();
        _ = EnsureWebViewAndNavigateAsync();
    }

    public override void Customized()
    {
        ApplyChromeStyle();
        if (_webViewReady)
        {
            _ = NavigateToWidgetAsync();
        }
    }

    public override void AddWidgetMenuOptions()
    {
        // Reserved for future BeWidgets native menu entries; BeWidgets provides
        // built-in Customize / Lock / Hide / Exit actions automatically.
    }

    private void ApplyChromeStyle()
    {
        var s = Settings;
        if (s.CornerRadius is not null)
        {
            RootBorder.CornerRadius = new CornerRadius(s.CornerRadius.Radius);
        }

        if (s.Border is not null && s.Border.Thickness is not null)
        {
            RootBorder.BorderThickness = new Thickness(s.Border.Thickness.Value);
            RootBorder.BorderBrush = new SolidColorBrush(s.Border.Color);
        }

        RootBorder.Background = s.TransparentBackground
            ? new SolidColorBrush(Colors.Transparent)
            : new SolidColorBrush(s.Background.Color);
    }

    private async Task EnsureWebViewAndNavigateAsync()
    {
        try
        {
            var userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "TokenTally",
                "BeWidgetsWebView2");
            Directory.CreateDirectory(userDataDir);

            var env = await CoreWebView2Environment.CreateWithOptionsAsync(
                browserExecutableFolder: null,
                userDataFolder: userDataDir,
                options: null);

            await WidgetWebView.EnsureCoreWebView2Async(env);
            var core = WidgetWebView.CoreWebView2;

            // Harden embedded widget surface.
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif

            core.NavigationStarting += Core_NavigationStarting;
            core.NavigationCompleted += Core_NavigationCompleted;

            _webViewReady = true;
            await NavigateToWidgetAsync();
        }
        catch (Exception ex)
        {
            ShowError($"WebView2 initialization failed: {ex.Message}");
        }
    }

    private async Task NavigateToWidgetAsync()
    {
        if (!_webViewReady || WidgetWebView.CoreWebView2 is null)
        {
            return;
        }

        var s = Settings;
        if (!Uri.TryCreate(s.HubUrl, UriKind.Absolute, out var baseUri) ||
            (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps))
        {
            ShowError($"Invalid Hub URL: {s.HubUrl}. Expected http:// or https://.");
            return;
        }

        _allowedOrigin = new Uri(baseUri.GetLeftPart(UriPartial.Authority));
        HideError();

        var core = WidgetWebView.CoreWebView2;

        // Replace any previously registered token-injection script so updated tokens take effect
        // in memory without ever placing HUB_READ_TOKEN in URL query strings or HTTP access logs.
        if (!string.IsNullOrEmpty(_activeScriptId))
        {
            core.RemoveScriptToExecuteOnDocumentCreated(_activeScriptId);
            _activeScriptId = null;
        }

        var readToken = ReadTokenStore.Load() ?? string.Empty;
        var expectedOriginJson = JsonSerializer.Serialize(_allowedOrigin.GetLeftPart(UriPartial.Authority));
        var tokenJson = JsonSerializer.Serialize(readToken);
        var hubUrlJson = JsonSerializer.Serialize(baseUri.ToString().TrimEnd('/'));

        var script =
            $"if (window.location.origin === {expectedOriginJson}) {{" +
            $"  window.__TOKEN_TALLY_WIDGET_TOKEN__ = {tokenJson};" +
            $"  window.__TOKEN_TALLY_WIDGET_HUB_URL__ = {hubUrlJson};" +
            $"  window.dispatchEvent(new Event('token-tally:widget-config'));" +
            $"}}";

        _activeScriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(script);

        var themeParam = ResolveThemeQueryParam(s.ThemeMode);
        var transparentParam = s.TransparentBackground ? "1" : "0";
        var targetUri = new Uri(
            baseUri,
            $"/widget?transparent={transparentParam}&theme={Uri.EscapeDataString(themeParam)}");

        core.Navigate(targetUri.ToString());
    }

    private static string ResolveThemeQueryParam(string mode)
    {
        if (mode is "dark" or "light")
        {
            return mode;
        }

        return WidgetApplication.Theme == ElementTheme.Light ? "light" : "dark";
    }

    private void Core_NavigationStarting(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs args)
    {
        if (_allowedOrigin is null || !Uri.TryCreate(args.Uri, UriKind.Absolute, out var nextUri))
        {
            args.Cancel = true;
            return;
        }

        var nextOrigin = nextUri.GetLeftPart(UriPartial.Authority);
        var allowed = _allowedOrigin.GetLeftPart(UriPartial.Authority);
        if (!string.Equals(nextOrigin, allowed, StringComparison.OrdinalIgnoreCase))
        {
            // Keep the embedded widget pinned strictly to the configured Hub origin.
            args.Cancel = true;
        }
    }

    private void Core_NavigationCompleted(CoreWebView2 sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (!args.IsSuccess)
        {
            ShowError($"Failed to load {Settings.HubUrl}/widget ({args.WebErrorStatus}).");
        }
        else
        {
            HideError();
        }
    }

    private void RetryButton_Click(object sender, RoutedEventArgs e)
    {
        _ = NavigateToWidgetAsync();
    }

    private void ShowError(string message)
    {
        ErrorMessageText.Text = message;
        ErrorOverlay.Visibility = Visibility.Visible;
    }

    private void HideError()
    {
        ErrorOverlay.Visibility = Visibility.Collapsed;
    }
}
