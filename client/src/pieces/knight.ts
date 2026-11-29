import { Board } from "../board";
import { Piece } from "../piece";
import { Util } from "../util";
import { Blank } from "./blank";

export class Knight extends Piece {
  constructor(coords: string, type: string) {
    super(coords, type);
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
    if ((aRanks != 1 && aRanks != 2) || (aFiles != 1 && aFiles != 2)) {
      return false;
    }
    if ((aRanks == 2 && aFiles != 1) || (aRanks == 1 && aFiles != 2)) {
      return false;
    }

    return true;
  }
}
