using System.Net.Http.Headers;
using BeWidgets.Widget;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using TokenTallyWidget.Models;
using TokenTallyWidget.Services;

namespace TokenTallyWidget.Views;

/// <summary>
/// BeWidgets customization tab for configuring Hub URL, read-only token, and theme.
/// </summary>
public sealed partial class PreferencesPage : Page, IBreadcrumbNavigable
{
    private static readonly HttpClient SharedHttp = new() { Timeout = TimeSpan.FromSeconds(10) };
    private bool _loading;

    public PreferencesPage()
    {
        InitializeComponent();
        LoadFromSettings();
    }

    private static CustomSettings Settings =>
        WidgetApplication.CustomSettings as CustomSettings ?? new CustomSettings();

    public List<Crumb> GetCrumbNavigationHeiarchy() =>
        new() { new Crumb("Preferences", typeof(PreferencesPage)) };

    private void LoadFromSettings()
    {
        _loading = true;
        var s = Settings;
        HubUrlBox.Text = s.HubUrl;
        ReadTokenBox.Password = ReadTokenStore.Load() ?? string.Empty;
        TransparentSwitch.IsOn = s.TransparentBackground;

        ThemeCombo.SelectedIndex = s.ThemeMode switch
        {
            "dark" => 1,
            "light" => 2,
            _ => 0,
        };
        _loading = false;
    }

    private void HubUrlBox_TextChanged(object sender, TextChangedEventArgs e)
    {
        if (_loading) return;
        Settings.HubUrl = HubUrlBox.Text;
    }

    private void ThemeCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_loading) return;
        if (ThemeCombo.SelectedItem is ComboBoxItem item && item.Tag is string tag)
        {
            Settings.ThemeMode = tag;
        }
    }

    private void TransparentSwitch_Toggled(object sender, RoutedEventArgs e)
    {
        if (_loading) return;
        Settings.TransparentBackground = TransparentSwitch.IsOn;
    }

    private void SaveTokenButton_Click(object sender, RoutedEventArgs e)
    {
        ReadTokenStore.Save(ReadTokenBox.Password);
        StatusText.Text = string.IsNullOrWhiteSpace(ReadTokenBox.Password)
            ? "Token cleared from Windows Credential Manager."
            : "Read-only token saved to Windows Credential Manager. Click Apply to reload widget.";
    }

    private void ClearTokenButton_Click(object sender, RoutedEventArgs e)
    {
        ReadTokenBox.Password = string.Empty;
        ReadTokenStore.Clear();
        StatusText.Text = "Read-only token cleared from Windows Credential Manager.";
    }

    private async void TestButton_Click(object sender, RoutedEventArgs e)
    {
        if (!Uri.TryCreate(Settings.HubUrl, UriKind.Absolute, out var baseUri))
        {
            StatusText.Text = "Invalid Hub URL.";
            return;
        }

        StatusText.Text = "Testing /api/v1/widget ...";
        try
        {
            var reqUri = new Uri(baseUri, "/api/v1/widget?tz=UTC&quotaDays=7");
            using var req = new HttpRequestMessage(HttpMethod.Get, reqUri);
            var token = ReadTokenBox.Password?.Trim();
            if (!string.IsNullOrEmpty(token))
            {
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            }

            using var resp = await SharedHttp.SendAsync(req);
            StatusText.Text = resp.IsSuccessStatusCode
                ? $"OK ({(int)resp.StatusCode}) — Hub /api/v1/widget responded cleanly."
                : $"Hub returned HTTP {(int)resp.StatusCode} ({resp.ReasonPhrase}).";
        }
        catch (Exception ex)
        {
            StatusText.Text = $"Connection failed: {ex.Message}";
        }
    }
}
