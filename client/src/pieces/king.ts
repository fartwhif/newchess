import { Board } from "../board";
import { Piece } from "../piece";
import { Util } from "../util";
import { Blank } from "./blank";

export class King extends Piece {
  constructor(coords: string, type: string) {
    super(coords, type);
  }
  isChecked(board: Board) {
    //let state = board.state.asPerspective(this.color);
    let otherColor = Util.otherColor(this.color);
    let them = board.state.findMany((piece) => otherColor == piece.color);
    let check = false;
    them.forEach((piece) => {
      if (!check) {
        board.interrupt(null);
        board.select(piece.coords, true);
        board.target_(super.coords, true);
        if (piece.canMove("", board, true)) {
          check = true;
        }
      }
    });
    board.interrupt(null);
    return check;
  }
  canMove(stageId: string, board: Board) {
    // movement validation in normalized space
    var state = board.state.asPerspective(this.color);
    var me = state.findOne((piece) => piece.selected);
    var target = state.findOne((piece) => piece.targeted);
    var hasTarget = !(target instanceof Blank);
    var cMe = me.coords;
    var cTgt = target.coords;

    var ncTgt = Util.CoordsToNormalizedNumeric(cTgt);
    var ncMe = Util.CoordsToNormalizedNumeric(cMe);

    var meX = ncMe[0];
    var meY = ncMe[1];

    var tgtX = ncTgt[0];
    var tgtY = ncTgt[1];

    var ranks = tgtY - meY;
    var files = tgtX - meX;

    var aRanks = Math.abs(ranks);
    var aFiles = Math.abs(files);

    if (hasTarget && target.color == me.color) {
      return false;
    }
    if (aRanks > 1 || aFiles > 1) {
      return false;
    }

    return true;
  }
}
