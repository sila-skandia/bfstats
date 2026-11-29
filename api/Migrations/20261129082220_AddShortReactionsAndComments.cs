using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace api.Migrations
{
    /// <inheritdoc />
    public partial class AddShortReactionsAndComments : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<int>(
                name: "CommentCount",
                table: "ReplayShorts",
                type: "INTEGER",
                nullable: false,
                defaultValue: 0);

            migrationBuilder.CreateTable(
                name: "ReplayShortComments",
                columns: table => new
                {
                    Id = table.Column<int>(type: "INTEGER", nullable: false)
                        .Annotation("Sqlite:Autoincrement", true),
                    ShortId = table.Column<int>(type: "INTEGER", nullable: false),
                    AuthorUserId = table.Column<int>(type: "INTEGER", nullable: false),
                    AuthorName = table.Column<string>(type: "TEXT", maxLength: 64, nullable: false),
                    Content = table.Column<string>(type: "TEXT", nullable: false),
                    CreatedAt = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_ReplayShortComments", x => x.Id);
                    table.ForeignKey(
                        name: "FK_ReplayShortComments_ReplayShorts_ShortId",
                        column: x => x.ShortId,
                        principalTable: "ReplayShorts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_ReplayShortComments_Users_AuthorUserId",
                        column: x => x.AuthorUserId,
                        principalTable: "Users",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "ReplayShortReactions",
                columns: table => new
                {
                    ShortId = table.Column<int>(type: "INTEGER", nullable: false),
                    UserId = table.Column<int>(type: "INTEGER", nullable: false),
                    Kind = table.Column<string>(type: "TEXT", maxLength: 16, nullable: false),
                    CreatedAt = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_ReplayShortReactions", x => new { x.ShortId, x.UserId, x.Kind });
                    table.ForeignKey(
                        name: "FK_ReplayShortReactions_ReplayShorts_ShortId",
                        column: x => x.ShortId,
                        principalTable: "ReplayShorts",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_ReplayShortReactions_Users_UserId",
                        column: x => x.UserId,
                        principalTable: "Users",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_ReplayShortComments_AuthorUserId",
                table: "ReplayShortComments",
                column: "AuthorUserId");

            migrationBuilder.CreateIndex(
                name: "IX_ReplayShortComments_ShortId_Id",
                table: "ReplayShortComments",
                columns: new[] { "ShortId", "Id" });

            migrationBuilder.CreateIndex(
                name: "IX_ReplayShortReactions_UserId",
                table: "ReplayShortReactions",
                column: "UserId");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "ReplayShortComments");

            migrationBuilder.DropTable(
                name: "ReplayShortReactions");

            migrationBuilder.DropColumn(
                name: "CommentCount",
                table: "ReplayShorts");
        }
    }
}
