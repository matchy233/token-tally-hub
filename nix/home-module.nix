{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.token-tally-agent;
  args =
    [
      "--hub-url"
      cfg.hubUrl
    ]
    ++ lib.optionals (cfg.machineName != null) [
      "--machine-name"
      cfg.machineName
    ]
    ++ lib.optionals (cfg.interval != null) [
      "--interval"
      (toString cfg.interval)
    ]
    ++ lib.optionals (cfg.dataDir != null) [
      "--data-dir"
      cfg.dataDir
    ]
    ++ cfg.extraArgs;
in
{
  options.services.token-tally-agent = {
    enable = lib.mkEnableOption "Token Tally agent collector daemon";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.token-tally-agent;
      description = "The token-tally-agent package to run.";
    };

    hubUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://127.0.0.1:8787";
      description = "Base URL of the Token Tally Hub.";
    };

    machineName = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Display name reported to the Token Tally Hub.";
    };

    interval = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "Sync interval in seconds.";
    };

    dataDir = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "State and scan cache directory.";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional systemd EnvironmentFile (for AGENT_INGEST_TOKEN).";
    };

    extraArgs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Additional command-line flags passed to token-tally-agent.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];

    systemd.user.services.token-tally-agent = {
      Unit = {
        Description = "Token Tally Agent";
        After = [ "network-online.target" ];
      };
      Service =
        {
          ExecStart = lib.escapeShellArgs ([ (lib.getExe cfg.package) ] ++ args);
          Restart = "always";
          RestartSec = 5;
          Environment = [
            "PATH=%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/current-system/sw/bin:%h/.local/bin:/usr/bin:/bin"
          ];
        }
        // lib.optionalAttrs (cfg.environmentFile != null) {
          EnvironmentFile = cfg.environmentFile;
        };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };
  };
}
