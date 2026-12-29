{
  description = "spec-gate: deterministic verification gate CLI for locked specs";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      # Only systems where the build and Bun hash have been verified.
      systems = [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      bunVersion = "1.5.0";
      bunSources = {
        aarch64-darwin = {
          asset = "bun-darwin-aarch64";
          hash = "sha256-8ZTCyXwYzzseVbW+hrzG8x2PthThltomaYbfRAJ+bmc=";
        };
        aarch64-linux = {
          asset = "bun-linux-aarch64";
          hash = "sha256-JPAjC8twdHz0iSAZeiK6TgV9Z2NjgaOnZLanf3Bi8Vk=";
        };
        x86_64-linux = {
          asset = "bun-linux-x64";
          hash = "sha256-qIJw1DASw90L9B8Zd691OFHDg7F5yImuHbqCLENTO44=";
        };
      };

      mkBun = pkgs:
        let
          info = bunSources.${pkgs.stdenv.hostPlatform.system};
        in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "bun";
          version = bunVersion;
          src = pkgs.fetchurl {
            url = "https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/${info.asset}.zip";
            hash = info.hash;
          };
          nativeBuildInputs = [ pkgs.unzip ]
            ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.autoPatchelfHook ];
          buildInputs = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
            pkgs.stdenv.cc.cc.lib
            pkgs.zlib
          ];
          unpackPhase = ''
            mkdir unpack
            unzip -q $src -d unpack
          '';
          sourceRoot = "unpack";
          dontStrip = true;
          dontFixup = !pkgs.stdenv.hostPlatform.isLinux;
          # auto-patchelf needs pyelftools; nixpkgs' python3.withPackages env
          # does not expose its site-packages to the env's python on Linux.
          PYTHONPATH = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux
            "${pkgs.python3.withPackages (ps: [ ps.pyelftools ])}/${pkgs.python3.sitePackages}";
          installPhase = ''
            mkdir -p $out/bin
            install -m 0755 ${info.asset}/bun $out/bin/bun
          '';
        };

      mkSpecGate = pkgs:
        let
          bun = mkBun pkgs;
          deps = pkgs.stdenvNoCC.mkDerivation {
            pname = "spec-gate-deps";
            version = "0.1.0";
            src = self;
            nativeBuildInputs = [ bun pkgs.cacert ];
            SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
            buildPhase = ''
              export HOME=$TMPDIR
              export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
              # Production deps only: devDependencies include platform-specific
              # native packages (typescript), which would make the FOD hash
              # differ per system. The production deps are pure JS.
              bun install --frozen-lockfile --ignore-scripts --production
            '';
            installPhase = ''
              mkdir -p $out
              cp -R node_modules $out/node_modules
            '';
            outputHashMode = "recursive";
            outputHashAlgo = "sha256";
            outputHash = "sha256-D0h/2pH4RKpPh5F3U3hpjQ5EbG1L6b/hiv0d959/KPk=";
          };
        in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "spec-gate";
          version = "0.1.0";
          src = self;
          nativeBuildInputs = [ bun ];
          buildPhase = ''
            export HOME=$TMPDIR
            cp -R ${deps}/node_modules ./node_modules
            bun build --compile --outfile spec-gate src/cli.ts
          '';
          installPhase = ''
            mkdir -p $out/bin
            install -m 0755 spec-gate $out/bin/spec-gate
          '';
          dontFixup = true;
          meta.mainProgram = "spec-gate";
        };
    in
    {
      packages = forAll (pkgs: {
        default = mkSpecGate pkgs;
        spec-gate = mkSpecGate pkgs;
        bun = mkBun pkgs;
      });

      apps = forAll (pkgs: {
        default = {
          type = "app";
          program = "${mkSpecGate pkgs}/bin/spec-gate";
        };
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ (mkBun pkgs) pkgs.git pkgs.unzip ];
        };
      });
    };
}
