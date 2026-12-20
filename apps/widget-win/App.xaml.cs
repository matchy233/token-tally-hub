using BeWidgets.Widget;
using TokenTallyWidget.Models;
using TokenTallyWidget.Views;

namespace TokenTallyWidget;

/// <summary>
/// BeWidgets custom widget entrypoint.
/// Inherits <see cref="WidgetApplication"/> so BeWidgets manages desktop pinning
/// (surviving Win+D), dragging, resizing, multi-monitor placement, and IPC lifecycle.
/// </summary>
public partial class App : WidgetApplication
{
    public App()
        : base(
            typeof(CustomSettings),
            typeof(PreferencesPage),
            typeof(AppearancePage),
            typeof(WidgetPage))
    {
        InitializeComponent();
    }
}
