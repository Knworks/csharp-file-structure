$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

# These literals are controlled fixtures. The extension does not instantiate a user's XAML.
$gridStart = '<Grid xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation">'
$red = '<Border Name="Red" Background="Red" />'
$blue = '<Border Name="Blue" Background="Blue" />'
$original = [Windows.Markup.XamlReader]::Parse($gridStart + $red + $blue + '</Grid>')
$reordered = [Windows.Markup.XamlReader]::Parse($gridStart + $blue + $red + '</Grid>')
foreach ($grid in @($original, $reordered)) {
    if ($grid.Children.Count -ne 2 -or [Windows.Controls.Panel]::GetZIndex($grid.Children[0]) -ne [Windows.Controls.Panel]::GetZIndex($grid.Children[1])) {
        throw 'Expected two children at the same ZIndex'
    }
}
if ($original.Children[1].Name -ne 'Blue' -or $reordered.Children[1].Name -ne 'Red') {
    throw 'Unexpected visual child order'
}
'WPF PASS equal-ZIndex child order Blue-on-top -> Red-on-top'
