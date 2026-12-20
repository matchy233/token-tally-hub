using BeWidgets.Widget;
using Microsoft.UI.Xaml.Controls;
using TokenTallyWidget.Models;

namespace TokenTallyWidget.Views;

/// <summary>
/// BeWidgets customization tab for outer container background, corner radius, and border.
/// </summary>
public sealed partial class AppearancePage : Page, IBreadcrumbNavigable
{
    public CustomSettings Settings =>
        WidgetApplication.CustomSettings as CustomSettings ?? new CustomSettings();

    public AppearancePage()
    {
        InitializeComponent();
    }

    public List<Crumb> GetCrumbNavigationHeiarchy() =>
        new() { new Crumb("Appearance", typeof(AppearancePage)) };
}
