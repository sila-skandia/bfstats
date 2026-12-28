namespace api.Auth.Models;

public class BulkAddPlayerNamesRequest
{
    public List<string> PlayerNames { get; set; } = [];

    /// <summary>When true, keep only requested aliases if at least one name can be linked.</summary>
    public bool ReplaceExisting { get; set; }
}
