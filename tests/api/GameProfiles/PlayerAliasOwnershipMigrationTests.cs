using api.Auth;
using api.Auth.Models;
using api.PlayerTracking;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Logging.Abstractions;

namespace api.tests.GameProfiles;

public sealed class PlayerAliasOwnershipMigrationTests
{
    [Fact]
    public async Task UpgradePreservesLegacyRowsAndStopsThemFromGrantingOwnership()
    {
        const string priorMigration = "20261227090000_CorrectInfantryStalingradRecordings";
        const string disputedName = " Legacy ";
        var created = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync();
        await using var db = new PlayerTrackerDbContext(new DbContextOptionsBuilder<PlayerTrackerDbContext>()
            .UseSqlite(connection).Options);
        var migrator = db.GetService<IMigrator>();
        await migrator.MigrateAsync(priorMigration);

        db.Users.AddRange(
            new User { Id = 1, Email = "one@example.test", IsActive = true },
            new User { Id = 2, Email = "two@example.test", IsActive = true },
            new User { Id = 3, Email = "three@example.test", IsActive = true });
        await db.SaveChangesAsync();
        await db.Database.ExecuteSqlInterpolatedAsync($"""
            INSERT INTO UserPlayerNames (Id, UserId, PlayerName, CreatedAt)
            VALUES (10, 1, {disputedName}, {created}),
                   (11, 2, {disputedName}, {created}),
                   (12, 1, 'Legacy', {created}),
                   (13, 2, ' legacy ', {created});
            """);

        await migrator.MigrateAsync();

        var stored = await db.UserPlayerNames.IgnoreQueryFilters().AsNoTracking().OrderBy(link => link.Id).ToListAsync();
        Assert.Equal([10, 11, 12, 13], stored.Select(link => link.Id));
        Assert.Equal([1, 2, 1, 2], stored.Select(link => link.UserId));
        Assert.All(stored, link => Assert.Equal(created, link.CreatedAt));
        Assert.Equal([true, true, false, false], stored.Select(link => link.IsDisputed));
        Assert.Equal(["Legacy", " legacy "], await db.UserPlayerNames.OrderBy(link => link.Id).Select(link => link.PlayerName).ToListAsync());

        foreach (var userId in new[] { 1, 2, 3 })
        {
            var conflict = Assert.IsType<ConflictObjectResult>(
                await GameLinkedNamesTestHarness.LinkAsync(db, disputedName, userId: userId));
            Assert.Equal("Alias already claimed", conflict.Value!.GetType().GetProperty("message")!.GetValue(conflict.Value));
        }

        // SQL writes cannot bypass either the legacy reservation or the unique active index.
        var reservation = await Assert.ThrowsAsync<SqliteException>(() => db.Database.ExecuteSqlInterpolatedAsync($"""
            INSERT INTO UserPlayerNames (UserId, PlayerName, CreatedAt) VALUES (3, {disputedName}, {created});
            """));
        Assert.Equal(1811, reservation.SqliteExtendedErrorCode);
        var update = await Assert.ThrowsAsync<SqliteException>(() =>
            db.Database.ExecuteSqlRawAsync("UPDATE UserPlayerNames SET IsDisputed = 0 WHERE Id = 10;"));
        Assert.Equal(1811, update.SqliteExtendedErrorCode);
        var uniqueness = await Assert.ThrowsAsync<SqliteException>(() => db.Database.ExecuteSqlInterpolatedAsync($"""
            INSERT INTO UserPlayerNames (UserId, PlayerName, CreatedAt) VALUES (3, 'Legacy', {created});
            """));
        Assert.Equal(2067, uniqueness.SqliteExtendedErrorCode);

        await migrator.MigrateAsync(priorMigration);
        Assert.Equal(2, await db.Database.SqlQuery<int>($"SELECT COUNT(*) AS Value FROM UserPlayerNames WHERE PlayerName = {disputedName}").SingleAsync());
        await migrator.MigrateAsync();
        Assert.False(await db.UserPlayerNames.AnyAsync(link => link.PlayerName == disputedName));

        var accounts = new AccountService(db, NullLogger<AccountService>.Instance);
        var export = Assert.IsType<AccountExport>(await accounts.ExportAsync(1));
        Assert.Contains(export.LinkedPlayerNames, link => link.PlayerName == disputedName);
        var deletion = Assert.IsType<AccountDeletionSummary>(await accounts.DeleteAsync(1));
        Assert.Equal(2, deletion.AliasesRemoved);
        Assert.False(await db.UserPlayerNames.IgnoreQueryFilters().AnyAsync(link => link.UserId == 1));
        Assert.False(await db.UserPlayerNames.AnyAsync(link => link.PlayerName == disputedName));
        Assert.IsType<ConflictObjectResult>(await GameLinkedNamesTestHarness.LinkAsync(db, disputedName, userId: 3));
    }
}
