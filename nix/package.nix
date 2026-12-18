{
  lib,
  t3code,
  fetchPnpmDeps,
  pnpm_12,
  fetchFromGitHub,
  nodejs_26,
  stdenv,
  libsecret,
  zstd,
  desktop ? true,
}:
let
  # Upstream's lockfile needs pnpm 12.26; nixpkgs still ships 12.9.
  pnpm =
    (pnpm_12.override {
      version = "12.26.0";
      srcHash = "sha256-2tfLwn9otsByuIEozksOVV9f7jcPhIkVveMd6CfkQdc=";
      cargoHash = "sha256-VIwECY9es+86zTHN6nI+E8AakBn+1aB1+U0jbcV2H88=";
      cargoPatches = [ ];
    }).overrideAttrs
      (old: {
        # Newer nixpkgs links zstd-sys against the system library.
        buildInputs = (old.buildInputs or [ ]) ++ [ zstd ];
        # nixpkgs backports security fixes to 12.9; 12.26 already includes them.
        patches = builtins.filter (p: !(lib.hasInfix "CVE-" (baseNameOf p))) (old.patches or [ ]);
      });
  spdx = fetchFromGitHub {
    owner = "spdx";
    repo = "license-list-data";
    rev = "c4a7237ec8f4654e867546f9f409749300f1bf4c";
    hash = "sha256-FbeeEBAg9ih6DkAsXdU6ruZwkC7A2u2zYBvblpl54q0=";
  };
  # Keep the fetched closure stable when consumers override nixpkgs.
  pnpmWorkspaces = [
    "@t3tools/monorepo"
    "t3..."
    "@t3tools/scripts..."
  ]
  ++ lib.optional desktop "@t3tools/desktop...";
  unwrapped = t3code.unwrapped.overrideAttrs (
    old:
    {
      version = (lib.importJSON ../apps/server/package.json).version;
      src = lib.cleanSource ../.;
      inherit pnpmWorkspaces;
      nativeBuildInputs = map (p: if (p.pname or "") == "pnpm" then pnpm else p) old.nativeBuildInputs;
      # The license plugin otherwise downloads these during the sandboxed build.
      postPatch = ''
        mkdir -p .generated/third-party-licenses/spdx/v3.28.0
        cp ${spdx}/json/details/*.json .generated/third-party-licenses/spdx/v3.28.0/
      '';
      pnpmDeps = fetchPnpmDeps {
        inherit pnpm;
        pname = "t3code-deps";
        src = lib.cleanSource ../.;
        inherit pnpmWorkspaces;
        fetcherVersion = 4;
        # pnpm fetches platform-specific optional packages, so macOS has its
        # own hashes.
        hash =
          let
            hashes =
              if stdenv.hostPlatform.isDarwin then
                {
                  desktop = "sha256-FoJ3Aosx51ALI0pp40doV/5LZVEoNTwC3eVBjpmo15s=";
                  cli = "sha256-5gt+rPePstpU8xF4EqvTPV3eguI6+wtpndiDzr7OQxQ=";
                }
              else
                {
                  desktop = "sha256-WWDwW/rusCKN5ymguzgqCKStyGlriomhd5ZuKm7QGGQ=";
                  cli = "sha256-CsYRq76bMIhCLoU38ylQ2TdhQlgPjtQBnRid7jrFK6E=";
                };
          in
          if desktop then hashes.desktop else hashes.cli;
      };
      # Upstream skips ELF patching in the vendored dependency tree. node-pty
      # still needs libstdc++, and Electron dlopens libsecret for safeStorage.
      # Device support installs its helpers with npm, which must be on the server's PATH.
      postInstall =
        (old.postInstall or "")
        + ''
          wrapProgram "$out/bin/t3" --prefix PATH : ${lib.makeBinPath [ nodejs_26 ]}
        ''
        + lib.optionalString stdenv.hostPlatform.isLinux ''
          wrapProgram "$out/bin/t3" \
            --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ stdenv.cc.cc.lib ]}
        ''
        + lib.optionalString (desktop && stdenv.hostPlatform.isLinux) ''
          wrapProgram "$out/bin/t3code-desktop" \
            --prefix LD_LIBRARY_PATH : ${
              lib.makeLibraryPath [
                stdenv.cc.cc.lib
                libsecret
              ]
            }
        '';
      meta = old.meta // {
        mainProgram = if desktop then "t3code-desktop" else "t3";
        changelog = "https://github.com/jardarton/t3code/blob/main/PATCH.md";
      };
    }
    // lib.optionalAttrs (!desktop) {
      pname = "t3-unwrapped";
      buildPhase = ''
        runHook preBuild
        pnpm exec vp run --filter t3 build
        runHook postBuild
      '';
      desktopItems = [ ];
      installPhase = ''
        runHook preInstall
        mkdir -p "$out/libexec/t3code/apps/server"
        cp -r --no-preserve=mode node_modules "$out/libexec/t3code/"
        cp -r --no-preserve=mode apps/server/{node_modules,dist} "$out/libexec/t3code/apps/server/"
        find "$out/libexec/t3code" -xtype l -delete
        # node-pty cannot chmod its helper in the immutable store at runtime.
        find "$out/libexec/t3code" -path '*/node-pty/prebuilds/darwin-*/spawn-helper' -exec chmod 755 {} +
        makeWrapper ${lib.getExe nodejs_26} "$out/bin/t3" \
          --add-flags "$out/libexec/t3code/apps/server/dist/bin.mjs"
        runHook postInstall
      '';
    }
  );
in
t3code.override {
  t3code-unwrapped = unwrapped;
  t3code-resource-monitor = t3code.resourceMonitor.overrideAttrs (
    {
      inherit (unwrapped) src version;
      sourceRoot = "source/native/resource-monitor";
      cargoHash = "sha256-QartZALjE2BxgfKcV3CJjtG6oSNE/Vcbz2ESx1UrRbk=";
    }
    // lib.optionalAttrs stdenv.hostPlatform.isDarwin {
      # Compares against `ps`, which is not on PATH in the build environment.
      checkFlags = [
        "--skip=mac_process_identities::reports_the_same_process_group_and_start_second_as_ps"
      ];
    }
  );
}
