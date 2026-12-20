using Windows.Security.Credentials;

namespace TokenTallyWidget.Services;

/// <summary>
/// Stores the optional read-only HUB_READ_TOKEN in Windows Credential Manager (DPAPI-encrypted per-user).
/// Never store HUB_INGEST_TOKEN in desktop widgets.
/// </summary>
public static class ReadTokenStore
{
    private const string VaultResource = "TokenTally.BeWidgets.ReadToken";
    private const string VaultUser = "read-only";

    public static string? Load()
    {
        try
        {
            var vault = new PasswordVault();
            var cred = vault.Retrieve(VaultResource, VaultUser);
            cred.RetrievePassword();
            return string.IsNullOrWhiteSpace(cred.Password) ? null : cred.Password;
        }
        catch
        {
            return null;
        }
    }

    public static void Save(string? token)
    {
        Clear();
        if (string.IsNullOrWhiteSpace(token))
        {
            return;
        }

        var vault = new PasswordVault();
        vault.Add(new PasswordCredential(VaultResource, VaultUser, token.Trim()));
    }

    public static void Clear()
    {
        try
        {
            var vault = new PasswordVault();
            var matches = vault.FindAllByResource(VaultResource);
            foreach (var item in matches)
            {
                vault.Remove(item);
            }
        }
        catch
        {
            // Element not found is expected when no credential has been saved yet.
        }
    }
}
