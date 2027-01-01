{
  description = "Token Tally Hub agent package and Home Manager module";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs:
        let
          agent = pkgs.callPackage ./nix/package.nix { };
        in
        {
          token-tally-agent = agent;
          default = agent;
        }
      );

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.token-tally-agent}/bin/token-tally-agent";
          meta = self.packages.${pkgs.stdenv.hostPlatform.system}.token-tally-agent.meta;
        };
      });

      checks = forAllSystems (pkgs: {
        token-tally-agent = self.packages.${pkgs.stdenv.hostPlatform.system}.token-tally-agent;
      });

      overlays.default = final: _prev: {
        token-tally-agent = final.callPackage ./nix/package.nix { };
      };

      homeManagerModules = {
        token-tally-agent = import ./nix/home-module.nix { inherit self; };
        default = self.homeManagerModules.token-tally-agent;
      };
    };
}
