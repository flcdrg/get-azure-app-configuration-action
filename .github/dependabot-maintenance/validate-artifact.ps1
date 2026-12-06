#requires -Version 7.4
[CmdletBinding()]
param(
    [string] $ArchivePath,
    [string] $Destination
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not ('DependabotArchivePayload' -as [type])) {
    # Keep CRC checks on .NET runtimes whose ZIP readers do not enforce them.
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Compression;

public static class DependabotArchivePayload
{
    private static readonly uint[] Table = CreateTable();

    private static uint[] CreateTable()
    {
        var table = new uint[256];
        for (uint i = 0; i < table.Length; i++)
        {
            uint value = i;
            for (int bit = 0; bit < 8; bit++)
                value = (value >> 1) ^ ((value & 1) == 0 ? 0u : 0xedb88320u);
            table[i] = value;
        }
        return table;
    }

    public static byte[] Read(ZipArchiveEntry entry)
    {
        using var source = entry.Open();
        using var output = new MemoryStream();
        var buffer = new byte[81920];
        uint crc = 0xffffffffu;
        int count;
        while ((count = source.Read(buffer, 0, buffer.Length)) != 0)
        {
            if (output.Length + count > entry.Length)
                throw new InvalidDataException("Artifact entry exceeds its declared size");
            for (int i = 0; i < count; i++)
                crc = Table[(crc ^ buffer[i]) & 0xff] ^ (crc >> 8);
            output.Write(buffer, 0, count);
        }
        if (output.Length != entry.Length || (crc ^ 0xffffffffu) != entry.Crc32)
            throw new InvalidDataException("Artifact entry has an invalid size or CRC");
        return output.ToArray();
    }
}
'@
}

function Expand-ValidatedArtifact {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string] $ArchivePath,
        [Parameter(Mandatory)]
        [string] $Destination
    )

    $bundle = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
    try {
        if ($bundle.Entries.Count -eq 0 -or $bundle.Entries.Count -gt 5000) {
            throw 'Artifact is empty or exceeds the entry limit'
        }
        $names = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $files = [System.Collections.Generic.List[string]]::new()
        $entries = [System.Collections.Generic.List[System.IO.Compression.ZipArchiveEntry]]::new()
        [long] $size = 0
        foreach ($entry in $bundle.Entries) {
            $name = $entry.FullName
            $parts = $name.TrimEnd([char] '/').Split('/')
            $mode = ([uint32] ($entry.ExternalAttributes -band 0xffff0000L)) -shr 16
            $type = $mode -band 0xf000
            $directory = $name.EndsWith('/')
            $unsafe = [string]::IsNullOrEmpty($name) -or
                $name.StartsWith('/') -or $name.Contains('\') -or $name.Contains(':') -or
                @($parts | Where-Object { $_ -in '', '.', '..' -or $_ -ieq '.git' }).Count -gt 0 -or
                @($name.ToCharArray() | Where-Object { [char]::IsControl($_) }).Count -gt 0 -or
                $type -notin 0, 0x8000, 0x4000 -or
                ($type -eq 0x4000 -and -not $directory) -or
                ($entry.ExternalAttributes -band 0x400) -ne 0
            if ($unsafe -or -not $names.Add($name)) {
                throw "Unsafe artifact entry: $name"
            }
            $size += $entry.Length
            if ($size -gt 100MB) {
                throw 'Artifact exceeds the uncompressed byte limit'
            }
            if (-not $directory) {
                $files.Add($name)
                $entries.Add($entry)
            }
        }
        if ($files.Count -eq 0) {
            throw 'Artifact contains no files'
        }
        foreach ($file in $files) {
            $parts = $file.Split('/')
            for ($index = 1; $index -lt $parts.Length; $index++) {
                if ($names.Contains(($parts[0..($index - 1)] -join '/'))) {
                    throw "Artifact file conflicts with a parent directory: $file"
                }
            }
        }
        # Read every payload before creating output, including encrypted/invalid entries.
        $payloads = [System.Collections.Generic.List[byte[]]]::new()
        foreach ($entry in $entries) {
            $payloads.Add([DependabotArchivePayload]::Read($entry))
        }
        $root = [System.IO.Path]::GetFullPath($Destination)
        if ([System.IO.Path]::Exists($root)) {
            throw 'Artifact destination must not already exist'
        }
        [void] [System.IO.Directory]::CreateDirectory($root)
        for ($index = 0; $index -lt $files.Count; $index++) {
            $target = [System.IO.Path]::Combine($root, $files[$index])
            [void] [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target))
            [System.IO.File]::WriteAllBytes($target, $payloads[$index])
        }
        $files.Sort([StringComparer]::Ordinal)
        return $files.ToArray()
    }
    finally {
        $bundle.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $files = @(Expand-ValidatedArtifact -ArchivePath $ArchivePath -Destination $Destination)
    ConvertTo-Json -InputObject $files -Compress
}
