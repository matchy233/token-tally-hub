using BeWidgets.Widget;

namespace TokenTallyWidget.Models;

/// <summary>
/// Persisted non-secret widget settings serialized by BeWidgets.
/// NOTE: Read-only HUB_READ_TOKEN is stored separately in Windows Credential Manager
/// via <see cref="Services.ReadTokenStore"/> so secrets never land in plaintext widget JSON.
/// </summary>
public sealed class CustomSettings : WidgetCustomSettings
{
    private string _hubUrl = "http://127.0.0.1:8787";
    private string _themeMode = "auto";
    private bool _transparentBackground = true;
    private WidgetBackground _background = new();
    private WidgetCornerRadius _cornerRadius = new(14);
    private WidgetBorder _border = new();

    /// <summary>Base URL of the self-hosted Token Tally Hub.</summary>
    public string HubUrl
    {
        get => _hubUrl;
        set => SetProperty(ref _hubUrl, string.IsNullOrWhiteSpace(value) ? "http://127.0.0.1:8787" : value.Trim().TrimEnd('/'));
    }

    /// <summary>Theme override passed to /widget: "auto", "dark", or "light".</summary>
    public string ThemeMode
    {
        get => _themeMode;
        set => SetProperty(ref _themeMode, value is "dark" or "light" ? value : "auto");
    }

    /// <summary>Whether to render /widget with a transparent glass surface.</summary>
    public bool TransparentBackground
    {
        get => _transparentBackground;
        set => SetProperty(ref _transparentBackground, value);
    }

    public WidgetBackground Background
    {
        get => _background;
        set => SetProperty(ref _background, value);
    }

    public WidgetCornerRadius CornerRadius
    {
        get => _cornerRadius;
        set => SetProperty(ref _cornerRadius, value);
    }

    public WidgetBorder Border
    {
        get => _border;
        set => SetProperty(ref _border, value);
    }
}
