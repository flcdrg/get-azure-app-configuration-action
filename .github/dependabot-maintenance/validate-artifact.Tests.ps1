BeforeAll {
    . "$PSScriptRoot/validate-artifact.ps1"

    function New-TestArchive {
        param([object[]] $Entries)
        $archive = Join-Path $TestRoot ("payload-{0}.zip" -f [guid]::NewGuid())
        $bundle = [System.IO.Compression.ZipFile]::Open(
            $archive, [System.IO.Compression.ZipArchiveMode]::Create
        )
        try {
            foreach ($item in $Entries) {
                $entry = $bundle.CreateEntry(
                    $item.Name, [System.IO.Compression.CompressionLevel]::NoCompression
                )
                if ($item.ContainsKey('Mode')) {
                    $entry.ExternalAttributes = $item.Mode -shl 16
                }
                $stream = $entry.Open()
                try {
                    $bytes = [byte[]] $item.Bytes
                    $stream.Write($bytes, 0, $bytes.Length)
                }
                finally {
                    $stream.Dispose()
                }
            }
        }
        finally {
            $bundle.Dispose()
        }
        return $archive
    }

    function Get-CentralDirectoryOffset {
        param([byte[]] $Bytes)
        for ($index = 0; $index -le $Bytes.Length - 4; $index++) {
            if ([BitConverter]::ToUInt32($Bytes, $index) -eq 0x02014b50) {
                return $index
            }
        }
        throw 'Missing fixture central directory'
    }
}

Describe 'Validated PowerShell artifact extraction' {
    BeforeEach {
        $TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("dependabot-pwsh-test-{0}" -f [guid]::NewGuid())
        [void] [System.IO.Directory]::CreateDirectory($TestRoot)
        $Destination = Join-Path $TestRoot 'output'
    }

    AfterEach {
        Remove-Item -LiteralPath $TestRoot -Recurse -Force
    }

    It 'extracts sorted nested and hidden files with exact binary bytes' {
        $archive = New-TestArchive @(
            @{ Name = 'nested/module.js'; Bytes = [byte[]] (97, 112, 112) }
            @{ Name = '.hidden-map'; Bytes = [byte[]] (0, 128, 255) }
            @{ Name = 'assets/icon.bin'; Bytes = [byte[]] (0, 1, 254) }
        )
        $files = @(Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination)
        $files.Count | Should-Be 3
        ($files -join '|') | Should-Be '.hidden-map|assets/icon.bin|nested/module.js'
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes("$Destination/.hidden-map")) | Should-Be 'AID/'
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes("$Destination/assets/icon.bin")) | Should-Be 'AAH+'
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes("$Destination/nested/module.js")) | Should-Be 'YXBw'
    }

    It 'rejects unsafe paths before creating output' -ForEach @(
        @{ Name = '../escape.txt' }
        @{ Name = 'nested/../../escape.txt' }
        @{ Name = '/absolute.txt' }
        @{ Name = 'nested//file.txt' }
        @{ Name = 'nested/./file.txt' }
        @{ Name = 'nested\file.txt' }
        @{ Name = 'C:/file.txt' }
        @{ Name = '.git/config' }
        @{ Name = "bad`nfile.txt" }
    ) {
        $archive = New-TestArchive @(
            @{ Name = 'safe.txt'; Bytes = [byte[]] (1) }
            @{ Name = $Name; Bytes = [byte[]] (2) }
        )
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*Unsafe artifact entry*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects symbolic links and non-regular Unix entry types' -ForEach @(
        @{ Mode = 0xa1ff }
        @{ Mode = 0x11ff }
    ) {
        $archive = New-TestArchive @(@{ Name = 'link'; Bytes = [byte[]] (1); Mode = $Mode })
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*Unsafe artifact entry*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects duplicate entry names before creating output' {
        $archive = New-TestArchive @(
            @{ Name = 'payload.js'; Bytes = [byte[]] (1) }
            @{ Name = 'payload.js'; Bytes = [byte[]] (2) }
        )
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*Unsafe artifact entry*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects file and parent-directory collisions before creating output' {
        $archive = New-TestArchive @(
            @{ Name = 'nested'; Bytes = [byte[]] (1) }
            @{ Name = 'nested/file.js'; Bytes = [byte[]] (2) }
        )
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*conflicts with a parent directory*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects archives above the 5000-entry limit' {
        $items = for ($index = 0; $index -le 5000; $index++) {
            @{ Name = "file-$index"; Bytes = [byte[]] (1) }
        }
        $archive = New-TestArchive $items
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*entry limit*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'accepts exactly 5000 archive entries' {
        $items = @(@{ Name = 'app.js'; Bytes = [byte[]] (1) })
        $items += for ($index = 1; $index -lt 5000; $index++) {
            @{ Name = "folder-$index/"; Bytes = [byte[]] @() }
        }
        $archive = New-TestArchive $items
        $files = @(Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination)
        $files.Count | Should-Be 1
        $files[0] | Should-Be 'app.js'
    }

    It 'accepts exactly 100 MiB of uncompressed payload' {
        $archive = Join-Path $TestRoot 'boundary.zip'
        $bundle = [System.IO.Compression.ZipFile]::Open(
            $archive, [System.IO.Compression.ZipArchiveMode]::Create
        )
        try {
            $entry = $bundle.CreateEntry('boundary.bin', [System.IO.Compression.CompressionLevel]::Optimal)
            $stream = $entry.Open()
            try {
                $buffer = [byte[]]::new(1MB)
                for ($index = 0; $index -lt 100; $index++) {
                    $stream.Write($buffer, 0, $buffer.Length)
                }
            }
            finally {
                $stream.Dispose()
            }
        }
        finally {
            $bundle.Dispose()
        }
        $files = @(Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination)
        $files.Count | Should-Be 1
        $files[0] | Should-Be 'boundary.bin'
        ([System.IO.FileInfo]::new("$Destination/boundary.bin")).Length | Should-Be 100MB
    }

    It 'rejects declared uncompressed size above the byte limit' {
        $archive = New-TestArchive @(@{ Name = 'large.bin'; Bytes = [byte[]] (1) })
        $bytes = [System.IO.File]::ReadAllBytes($archive)
        $offset = Get-CentralDirectoryOffset $bytes
        [BitConverter]::GetBytes([uint32] (100MB + 1)).CopyTo($bytes, $offset + 24)
        [System.IO.File]::WriteAllBytes($archive, $bytes)
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*uncompressed byte limit*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects corrupted CRCs before creating output' {
        $archive = New-TestArchive @(@{ Name = 'payload.js'; Bytes = [byte[]] (1) })
        $bytes = [System.IO.File]::ReadAllBytes($archive)
        $offset = Get-CentralDirectoryOffset $bytes
        $bytes[$offset + 16] = $bytes[$offset + 16] -bxor 0xff
        [System.IO.File]::WriteAllBytes($archive, $bytes)
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw -ExceptionMessage '*CRC*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects encrypted entries before creating output' {
        $archive = New-TestArchive @(@{ Name = 'payload.js'; Bytes = [byte[]] (1) })
        $bytes = [System.IO.File]::ReadAllBytes($archive)
        $offset = Get-CentralDirectoryOffset $bytes
        $bytes[$offset + 8] = $bytes[$offset + 8] -bor 1
        $bytes[6] = $bytes[6] -bor 1
        [System.IO.File]::WriteAllBytes($archive, $bytes)
        { Expand-ValidatedArtifact -ArchivePath $archive -Destination $Destination } |
            Should-Throw
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'rejects empty and directory-only archives without creating output' {
        $empty = New-TestArchive @()
        { Expand-ValidatedArtifact -ArchivePath $empty -Destination $Destination } |
            Should-Throw -ExceptionMessage '*empty*'
        $directories = New-TestArchive @(@{ Name = 'folder/'; Bytes = [byte[]] @() })
        { Expand-ValidatedArtifact -ArchivePath $directories -Destination $Destination } |
            Should-Throw -ExceptionMessage '*no files*'
        [System.IO.Directory]::Exists($Destination) | Should-BeFalse
    }

    It 'emits a JSON array for a single file when invoked by the controller' {
        $archive = New-TestArchive @(@{ Name = 'app.js'; Bytes = [byte[]] (1) })
        $json = & pwsh -NoProfile -NonInteractive -File "$PSScriptRoot/validate-artifact.ps1" `
            -ArchivePath $archive -Destination $Destination
        $LASTEXITCODE | Should-Be 0
        $files = ConvertFrom-Json -InputObject $json -NoEnumerate
        $files.GetType().IsArray | Should-BeTrue
        $files.Count | Should-Be 1
        $files[0] | Should-Be 'app.js'
    }
}
