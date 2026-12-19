namespace api.Maintenance;

/// <summary>
/// Marks an endpoint as read-only / safe to execute during maintenance mode,
/// even if its HTTP method is POST or other normally mutating verbs.
/// </summary>
[AttributeUsage(AttributeTargets.Method | AttributeTargets.Class, Inherited = true, AllowMultiple = false)]
public sealed class AllowDuringMaintenanceAttribute : Attribute
{
}
