namespace api.Recordings.Models;

/// <summary>
/// Which recorder wrote a recording (features/recording-source), from its header's
/// <c>plus</c>. A server recording comes from the server-side recorder
/// (<c>server-replay-recorder/N</c>, features/server-replay-recorder) and covers every player
/// on the battlefield. A client recording covers one player's view, whether recorded by
/// bf42plus or the Unreal client. <see cref="Recording.Engine"/> identifies the engine.
/// </summary>
public enum RecordingSource
{
    /// <summary>Not read yet: a row shared before the source was kept, until the file check
    /// (<see cref="api.Recordings.RecordingFileReconciler"/>) reads its header.</summary>
    Unknown = 0,

    /// <summary>A player's client records one player's view.</summary>
    Client = 1,

    /// <summary>The server-side recorder: the whole battlefield.</summary>
    Server = 2,
}
