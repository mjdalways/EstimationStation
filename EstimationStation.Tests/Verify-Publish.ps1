$ErrorActionPreference = 'Stop'

$project = Join-Path (Split-Path -Parent $PSScriptRoot) 'EstimationStation.csproj'
$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$outputName = 'estimation-publish-test-' + [Guid]::NewGuid().ToString('N')
$output = Join-Path $temp $outputName

try {
    dotnet publish $project --configuration Release -p:PublishProfile=FolderProfile --output $output --source https://api.nuget.org/v3/index.json
    if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE." }

    $excluded = 'rooms', '_assets', 'Backups', 'App_Data', 'EstimationStation.Tests', 'EstimationStation.Tests.dll', 'wwwroot/js/wgt-test.js'
    foreach ($relativePath in $excluded) {
        if (Test-Path -LiteralPath (Join-Path $output $relativePath)) {
            throw "Unexpected publish content: $relativePath"
        }
    }

    $required = 'EstimationStation.exe', 'web.config', 'QRCoder.dll', 'WebPush.dll', 'Magick.Native-Q8-x86.dll', 'wwwroot/js/room-contact-shading.js'
    foreach ($relativePath in $required) {
        if (-not (Test-Path -LiteralPath (Join-Path $output $relativePath) -PathType Leaf)) {
            throw "Missing publish content: $relativePath"
        }
    }

    foreach ($material in 'carpet', 'concrete', 'marble', 'tile', 'wood') {
        foreach ($map in 'color', 'normal', 'roughness') {
            $relativePath = "wwwroot/textures/$material/$map-reduced.webp"
            if (-not (Test-Path -LiteralPath (Join-Path $output $relativePath) -PathType Leaf)) {
                throw "Missing reduced-quality texture: $relativePath"
            }
        }
    }

    Write-Output 'Folder publish passed the runtime-data exclusions and required-file checks.'
}
finally {
    if (Test-Path -LiteralPath $output -PathType Container) {
        $resolved = (Resolve-Path -LiteralPath $output).ProviderPath
        $publishedDirectory = Get-Item -LiteralPath $resolved
        if ($publishedDirectory.Parent.FullName -eq $temp.TrimEnd('\') -and
            $publishedDirectory.Name -eq $outputName -and
            -not ($publishedDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
